# Leads, tracking, the Meta Pixel and Google Ads

How enquiries reach the clinic, what each lead carries, and how to test the Pixel. The environment variables are listed in `.env.example`. Set them in `.env.local` for development and in Vercel for each deployment.

## What a lead carries

Every successful enquiry becomes one flat record with these fields:

- `lead_id`, `received_at`, `clinic`, `concern_page`
- the form fields: `name`, `mobile` (normalised to 07…), `email`, `concern`, `treated_before`, `start_when`
- `ad_group` (from `?h=`), `page`, `landing_page`
- `gclid`, `fbclid`, `utm_source`, `utm_medium`, `utm_campaign`, `utm_term`, `utm_content`

Tracking is read from the landing URL and kept for the whole visit in `sessionStorage`, so it survives reloads. A new ad click in the same visit replaces the older values.

The form and the Server Action share one Zod schema (`lib/enquiry-schema.ts`). The browser shows mistakes instantly, and the server checks again before anything is sent.

## Where leads go

Set `LEAD_DESTINATIONS` to `email`, `webhook`, or `email,webhook`. A lead counts as delivered if at least one destination accepts it, and failures are logged by lead ID only, never with personal details.

If nothing is configured in production, the form shows "We couldn't send your enquiry… call the clinic" rather than dropping the lead. In development, an unconfigured form accepts the lead without sending it.

### Email (Resend)

1. Create a Resend account and verify the sending domain (for example `send.clinic-domain.co.uk`).
2. Set `RESEND_API_KEY`, `LEAD_EMAIL_FROM` (on that verified domain) and `LEAD_EMAIL_TO` (comma-separated for several inboxes).
3. Each email has the call-back number in its first line and replies go to the patient's email when they gave one. A per-lead idempotency key means a retry never sends the same lead twice.

To test without emailing anyone real, set `LEAD_EMAIL_TO=delivered@resend.dev`.

### Google Sheet (via the webhook)

1. Create a sheet whose first row is the field names listed above, in any order.
2. Open Extensions → Apps Script and paste:

   ```js
   const SECRET = "same value as LEAD_WEBHOOK_SECRET"

   function doPost(e) {
     const lead = JSON.parse(e.postData.contents)
     // Apps Script can't read request headers, so the secret also travels
     // as ?key= on the web app URL
     if (SECRET && e.parameter.key !== SECRET) {
       return ContentService.createTextOutput("forbidden")
     }
     const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0]
     const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0]
     sheet.appendRow(headers.map((h) => lead[h] ?? ""))
     return ContentService.createTextOutput("ok")
   }
   ```

3. Deploy → New deployment → Web app. Execute as: Me. Who has access: Anyone.
4. Set `LEAD_WEBHOOK_URL` to the web app URL plus `?key=<secret>`, and `LEAD_WEBHOOK_SECRET` to the same secret.

### GoHighLevel (direct, recommended)

`LEAD_DESTINATIONS=ghl,email` sends each lead straight into the clinic's GHL sub-account through API v3, with no workflow needed in between. Each lead goes through these steps:

1. **Contact upserted.** It is matched on phone or email by the sub-account's duplicate rules, with the phone sent as +44 and the source set to "Ads landing page: <treatment>".
2. **Tags added:** `ads`, the treatment (e.g. `morpheus8`) and `source-google` or `source-meta`. Tags are added, so a returning contact keeps the tags they already had.
3. **Opportunity opened** in the ads pipeline at its first stage (or the stage set), with its value set to the page's lowest "from" price (e.g. £350 for Morpheus8, so the pipeline shows the potential value of all leads), unless the contact already has an open one there.
4. **Note added** with every answer and the full tracking: ad group, page, landing page, UTMs, GCLID, fbclid and lead ID.

Setup:

1. **Create the pipeline.** In the sub-account, go to Settings → Opportunities & Pipelines → Pipelines and create the ads pipeline. Azira's is "Ads Pipeline": New Lead → Contacted → Consultation Booked → Consultation Attended → Treatment Booked (won and lost are GHL statuses, not stages).
2. **Create the token.** Go to Settings → Private Integrations → Create New Integration, with the scopes `contacts.write`, `opportunities.write` and `opportunities.readonly`.
3. **Set the environment variables:**
   - `GHL_PRIVATE_TOKEN` (the token from step 2)
   - `GHL_LOCATION_ID`, which is in the URL: `/v2/location/<id>/…`
   - Nothing for the pipeline if it's called "Ads Pipeline": it's looked up by name and new leads land in its first stage. For another name, set `GHL_PIPELINE_NAME`. To skip the lookup, set `GHL_PIPELINE_ID` and `GHL_PIPELINE_STAGE_ID`.
4. **Optionally, file tracking in custom fields too.** Create contact custom fields (GCLID, UTM campaign, and so on) and set `GHL_CONTACT_FIELDS` to a JSON map of lead field → field id, e.g. `{"gclid":"<id>","utm_campaign":"<id>"}`.
5. **Test it.** Submit a test enquiry from the preview, then check the contact, tags, opportunity and note in GHL.

Failures are logged by lead ID only. If GHL is down, the `email` destination still delivers the lead.

### GoHighLevel (inbound webhook alternative)

1. In GHL, create a Workflow with the **Inbound Webhook** trigger and copy its URL.
2. Set `LEAD_WEBHOOK_URL` to that URL and submit one test enquiry, so GHL can read the fields.
3. Map the fields to the contact (name, mobile → phone, email) and add the UTM, GCLID and fbclid values to custom fields, then build the follow-up steps (assign a nurse, SMS, pipeline stage).

To send email *and* log to a sheet or GHL, use `LEAD_DESTINATIONS=email,webhook`. For more than one webhook target, point the webhook at Zapier or Make and fan out from there.

## Cookie consent and the Meta Pixel

- The banner (`components/consent.tsx`) offers **Reject** and **Accept** as equal buttons. Nothing that tracks loads before Accept.
- The choice is stored in `localStorage` for about six months.
- **Cookie settings** at the foot of the page reopens the banner. Rejecting after accepting tells the Pixel to revoke consent.
- With `NEXT_PUBLIC_META_PIXEL_ID` set (digits only) and consent given, the Pixel loads and sends **PageView**.
- A successful enquiry sends **Lead** with `content_name` set to the concern and `eventID` set to the lead ID. That ID is also in the lead record and is the server-side (Conversions API) event ID, so Meta counts the lead once.
- `META_DOMAIN_VERIFICATION` adds the `facebook-domain-verification` meta tag that Business Manager asks for.

## Meta Conversions API (server-side Lead)

The browser Pixel misses some leads: ad blockers, browser privacy settings and some in-app browsers stop it. With `META_CAPI_ACCESS_TOKEN` set, the server also sends every Lead straight to Meta (`lib/meta-conversions.ts`), so Meta still learns which ads bring enquiries.

- **Counted once.** The server event uses the lead ID as its `event_id`, the same ID the Pixel sends as `eventID`, so Meta keeps one Lead when both arrive.
- **Same consent rule.** The form sends the visitor's cookie choice, and the server only sends the event when it is "granted". A visitor who rejected or ignored the banner sends nothing to Meta, from the browser or the server.
- **Better matching.** The event carries the mobile (as 44…), email, first and last name and country, each SHA-256 hashed as Meta requires, plus the visitor's IP address, user agent, the Pixel's `_fbp` cookie and the ad click ID (`_fbc`, or rebuilt from the `fbclid` the visit landed with). Personal details are never sent unhashed and never logged.
- **Never blocks the lead.** It runs after the visitor sees the success message (`after()`), only once the lead has reached GHL or email. A failure is logged as `[meta] Conversions API rejected lead <id>` with Meta's error and trace ID; a success as `[meta] Conversions API received lead <id>`.

Setup:

1. In Events Manager, open the Pixel → **Settings** → **Conversions API** → **Generate access token**.
2. Set `META_CAPI_ACCESS_TOKEN` in Vercel (Production, as a Secret) and redeploy. The Pixel ID is the same `NEXT_PUBLIC_META_PIXEL_ID`.
3. To test, copy the code from **Test events** into `META_CAPI_TEST_EVENT_CODE`, redeploy, accept cookies on the live page and submit a test enquiry. Test events should show **Lead** twice, once from the browser and once from the server, marked as deduplicated. Then remove the test code and redeploy, or every server event keeps going to Test events only.
4. After a few days, **Overview → Lead** shows the event match quality and how many events came from the server.

The Results block can also be hidden for Meta traffic (any `utm_source` of facebook, fb, instagram, ig or meta, or an `fbclid`) by setting `hideResultsForMeta: true` in the concern's content file. The proxy then serves a prebuilt version without it.

## Google Ads conversions

- `components/google-ads.tsx` loads Google's tag (gtag.js) only after **Accept**, the same as the Pixel. Rejecting later sends a consent update that turns ad storage off.
- Set `NEXT_PUBLIC_GOOGLE_ADS_ID` (`AW-` plus digits) and `NEXT_PUBLIC_GOOGLE_ADS_LEAD_LABEL`. Both are baked in at build time, so redeploy after changing them.
- Create the conversion in Google Ads: **Goals → Conversions → New conversion action → Website → Add manually**, category **Submit lead form**, count **One**. Under **Tag setup → Install the tag yourself**, the event snippet shows `send_to: 'AW-123456789/AbC-dEfGhIj'`: the part before the slash is the ID, the part after is the label.
- A successful enquiry sends the `conversion` event with the lead ID as `transaction_id`, so one lead counts once.
- gtag reads the click's `gclid` from the landing URL, which the proxy leaves unchanged. Every lead also carries the GCLID into GHL, so conversions can be uploaded offline (for example "booked" or "treated") if that's wanted later.
- Visitors who reject cookies aren't counted by the tag. Their GCLID still reaches GHL with the lead.

To test: install **Google Tag Assistant** (tagassistant.google.com), connect it to the page, accept cookies, and submit a test enquiry. The conversion event should show with the ID, label and transaction ID. In Google Ads the action reads "Recording conversions" within a few hours.

## Testing the Pixel

### Meta Pixel Helper (Chrome extension)

1. Install **Meta Pixel Helper** from the Chrome Web Store.
2. Open the live page, for example `https://<clinic-subdomain>/skin-laxity?h=jawline&utm_source=facebook`.
3. Before choosing in the banner, the helper should find **no pixel**. That proves consent gating works.
4. Click **Accept**. The helper should show your Pixel ID with **PageView**.
5. Submit the form with test details. The helper should add **Lead**, showing the event ID and `content_name`.
6. Click **Cookie settings** then **Reject**, and reload. The helper should find no pixel again.

### Events Manager → Test events

1. In Meta Events Manager, open the Pixel (data source) and go to **Test events**.
2. Under **Confirm your website's events are set up correctly**, enter the page URL and click **Open website**. That opens the page in a tagged session.
3. Accept cookies in the banner. **PageView** should appear in Test events within a few seconds.
4. Submit a test enquiry. **Lead** should appear, with the event ID matching the lead ID in the email, sheet or GHL record.
5. Use obviously fake details and delete the test leads afterwards. Test events don't affect live reporting.

If nothing shows, check the following:

- `NEXT_PUBLIC_META_PIXEL_ID` was set before the build. It is baked in at build time, so redeploy after changing it.
- The ID is digits only.
- An ad blocker isn't blocking `connect.facebook.net`.
- You clicked Accept in this browser.
