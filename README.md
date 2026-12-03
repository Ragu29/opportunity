# OneSify Opportunity Service

This service creates opportunities in Oracle Sales Cloud (OSC) for every OneSify product. It holds all OSC calls, retries, idempotency, status mails and the drop logic. A product service (crossconnect-domestic, crossconnect corp, ...) only sends its request data and a `productCode`.

```
crossconnect-domestic ─┐   HTTPS + x-api-key
crossconnect (corp) ───┼──► opportunity service ──► Oracle Sales Cloud
future product ────────┘        │      ▲
                                │      └─ callbacks: opportunity.created, salesOrder.created, flow.completed, failed, dropped
                                └─ MongoDB: opportunities, opportunity_documents
```

## How it differs per product

The Oracle calls and payload shapes are the same for every product. Only the values in `config/products/<code>.js` change: sales method, stage ids, lead BU, product group ids, opportunity type, name / proposal prefix, currency, attachment title, drop rule and mail subject.

| Code | Product | Status |
|---|---|---|
| `CCD` | CrossConnect Domestic | enabled (values taken from crossconnect-domestic) |
| `CCC` | CrossConnect Corporate | **disabled**: fill in the Oracle ids in `config/products/ccc.js`, then set `enabled: true` |

The service refuses to start if an enabled product is missing a required value.

## Flow

| Stage | Oracle call | Trigger |
|---|---|---|
| 1 | AccountTeam owner → contact (reused if the same name, mobile and email already exist for the account) → `POST opportunities` | `POST /opportunity/create` |
| 2 | `POST salesOrders` (Quote "In Progress") | right after stage 1 |
| 3 | `PATCH salesOrders` Status "Proposal Approved" | `POST /opportunity/order-placed` |
| 4 | `PATCH opportunities` stage "Proposal submitted" | after 3 |
| 5 | `POST opportunities/{no}/child/Attachment` (proposal PDF, Title "Others", `CCD-PR-{reqId}.pdf`) | after 4 |
| 6 | `POST opportunities/{no}/child/Attachment` (signed PDF, Title "PO Document", `CCD-SO-{reqId}.pdf`) | after 5 |
| 7 | `PATCH opportunities` stage "PO received" + `PONumber_c`, `PODate_c`, `POValue_c`, `ContractPeriod_c`, `AttachmentType_c` "PO". Only sent when `POValue_c` equals the sales order `OrderTotal` (stage 2) | after 6 |
| 8 | `PATCH salesOrders` Status "Order To ERP" | after 7 |
| drop | `PATCH salesOrders` "Cancelled", then `PATCH opportunities` "DROPPED" | `POST /opportunity/drop` |

How failures are handled:

- **Retries.** Every step is retried (`OPPORTUNITY_RETRY_ATTEMPTS`, default 4). After the last attempt, one failure mail goes out and a `failed` callback is sent.
- **No duplicates.** Each create (opportunity, sales order, each attachment) is locked as `IN_PROGRESS` / `UNKNOWN` / `CREATED`. After a timeout or 5xx, the next attempt looks the record up in Oracle before posting again, so nothing is created twice.
- **PO value check.** Before stage 7, `POValue_c` is compared with the sales order `OrderTotal` (the stage 2 payload, or Oracle's value when it was not stored). If they differ, stage 7 is not sent, not retried, and a failure mail + `failed` callback go out (`PO_VALUE_MISMATCH`). Correct the quote, then send `/order-placed` again.
- **Process log.** Every log line of a request (API calls, each Oracle request and response with payload, retries, mails, callbacks, errors) is also stored in MongoDB `opportunity_logs` and returned by `GET /logs/:productCode/:reqId`. Kept `OPPORTUNITY_LOG_RETENTION_DAYS` (default 365) days; `OPPORTUNITY_DB_LOGS=false` turns it off. Failure mails show the link.
- **One run at a time.** Stages 2–8 of a request run under a MongoDB lease lock, so only one run is active even with several pm2 instances. A trigger that arrives during a run makes that run go once more.

## API

The base path is `/onesify/opportunity/api/v1/opportunity`. Every call needs the `x-api-key` header, and a key only works for its own product (`SERVICE_API_KEYS=CCD:...,CCC:...`).

### `POST /create` → 202
```json
{
  "productCode": "CCD",
  "reqId": "20000",
  "customer": { "oscPartyNo": "2016", "oscPartyId": "300000619458508", "ebsAccountNo": "EBS1", "companyName": "Acme" },
  "contact":  { "firstName": "Asha", "lastName": "K", "mobile": "9876543210", "email": "asha@example.com" },
  "lines":    [{ "productGroup": "Fiber", "quantity": 2, "totalArc": 2000, "totalOtc": 500 }],
  "contractPeriod": "1 Year",
  "requestCreatedDate": "2026-10-20T05:00:00.000Z"
}
```
- Everything is validated first: a bad request gets a 400 before any Oracle call.
- `productGroup` must be a key of the product's `prodGroupIds`.
- `contractYears` (number) can be sent instead of `contractPeriod`.
- Revenue per line: `UnitPrice = ARC + OTC` (line totals for all its links), `TCV = OTC + ARC × years`, `Quantity` always `1` (opportunity and sales order). A line with quantity 0 is not sent.

### `POST /order-placed` → 202
`{ "productCode", "reqId", "proposalDocument": { "base64": "<proposal PDF>" }, "attachment": { "base64": "<signed PDF>" }, "po": { "number": "2000", "date": "2026-09-24", "value": 3000 } }`. Either document can be `{ "url": "https://<allowed host>/..." }` instead.
- Starts stages 3–8. If the opportunity doesn't exist yet, the flag is kept and the stages run once it is created.
- `proposalDocument` is needed for stage 5 and `attachment` for stage 6. `po.number` and `po.date` (`YYYY-MM-DD`) are needed for stage 7. `po.value` and `po.contractPeriod` are optional: when sent (CCD reads them from its quote: `totalPrice`, `contractPeriod`) they are used as sent, otherwise ARC + OTC of the `/create` lines and the `/create` contract period.
- Sending it again re-runs only what is still missing, for example after stage 6 failed because the document wasn't signed yet, or stage 7 failed because `po` wasn't sent. Documents already attached are not sent to Oracle again.
- A URL is only downloaded from hosts listed in `ALLOWED_DOCUMENT_HOSTS`.

### Other endpoints
| Call | Purpose |
|---|---|
| `GET /:productCode/:reqId` | Ids and status of every step |
| `GET /logs/:productCode/:reqId[?limit=5000]` | Every log line of the request's opportunity process, oldest first |
| `POST /retry` `{productCode, reqId}` | Run again whatever is missing (after fixing the cause of a failure mail) |
| `POST /save` `{productCode, reqId, opportunityId, opportunityNumber, orderHeaderId?, attachmentDocumentId?, retryAttachment?}` | Reconcile ids that exist in Oracle but were not saved |
| `GET /drop-candidates/:productCode[?includeDropped=true]` | Opportunities older than the product's drop period |
| `POST /drop` `{productCode, reqId, requestStatus?}` | Cancel quote + drop opportunity. Refused (409) if too recent, order placed, or a step is in progress |
| `GET /products` | Configured products |
| `GET /onesify/opportunity/api/v1/health` | Health check (no key) |

### Callbacks
The service sends `POST` to the product's `CALLBACK_URL_<CODE>` with `Authorization: Bearer <CALLBACK_TOKEN>`:
```json
{ "event": "opportunity.created", "productCode": "CCD", "reqId": "20000", "opportunityId": "...", "opportunityNumber": "...", "orderHeaderId": null, "at": "..." }
```
- Events: `opportunity.created`, `salesOrder.created`, `flow.completed`, `failed` (with `stage` and `error`), `dropped`.
- Callbacks are retried, then logged. Treat them as hints: `GET /:productCode/:reqId` is always the source of truth.

## Connecting a product

1. **Config:** add or fill `config/products/<code>.js` with that product's Oracle ids, register it in `config/products/index.js`, and set `enabled: true`.
2. **Keys and URLs:** in this service's env, add `<CODE>:<key>` to `SERVICE_API_KEYS`, plus `CALLBACK_URL_<CODE>` and `MAIL_RECIPIENTS_<CODE>`.
3. **In the product service:**
   - Copy [docs/product-integration/opportunityClient.js](docs/product-integration/opportunityClient.js).
   - Write a mapper from its quote to the `/create` body. [ccdOpportunityMapper.js](docs/product-integration/ccdOpportunityMapper.js) is the CCD example.
   - Call `create` when the quote is ready and `orderPlaced` when the order is placed.
   - Add a callback route that saves `opportunityId` / `opportunityNumber` on its request.
4. **Drop (only if the product drops stale requests):** a daily job calls `dropCandidates()`. For each candidate whose own status is still stale, it calls `drop()`. On `dropped` / `already_dropped`, the product hides its request (CCD: `quoteccds.isActive = false`).

## Run locally
```
cp .env.example .env.dev   # fill in Mongo, Oracle test credentials, keys
npm install
npm run dev                # http://localhost:3040/onesify/opportunity/api/v1/health
npm test                   # in-memory Mongo + stubbed Oracle; nothing external is called
```

## Deploy on the OneSify server
The service runs next to the other product backends, as `/home/sslportal/onesify/opportunity` (Node 20.19 or newer):
```
cd /home/sslportal/onesify
git clone https://github.com/Ragu29/opportunity.git opportunity
cd opportunity && npm ci --omit=dev
# env file: .env.dev on demo, .env on prod (never both on prod)
pm2 start ecosystem.config.js              # demo (NODE_ENV dev)
pm2 start ecosystem.config.js --env prod   # prod
pm2 save
```
- **One instance.** `ecosystem.config.js` runs one process and gives a restart 70 s to finish running Oracle calls. At startup, work a stopped process left unfinished is resumed (`services/recovery.js`).
- **Certificates are always verified.** `cert/server.crt` holds only the `*.sifytechnologies.com` certificate, so:
  - `SSL_CHAIN_PATH`: the Sectigo intermediate, sent with this service's certificate.
  - `TLS_CA_FILE`: the same intermediate, used to verify the product's callback endpoint, which sends no chain.
  - `CALLBACK_TLS_SERVERNAME`: a `*.sifytechnologies.com` name, because callbacks go to `https://localhost:<port>`.
- Pick a free `PORT` (`ss -ltnp`). Products on the same server call `https://localhost:<PORT>`, so a gateway rule is only needed for outside access.

### Moving CCD over (crossconnect-domestic `USE_OPPORTUNITY_SERVICE`)
1. Start this service and check `/health` and `/products`.
2. Set CCD's `OPPORTUNITY_*` values and `USE_OPPORTUNITY_SERVICE=true`, then restart CCD. Its in-process flow stops with the restart.
3. Right after: `node scripts/migrate-ccd.js` (dry run), then `--apply`. It inserts records or fills in missing fields, never overwrites, and is safe to run again. It also lists requests nothing will start by itself; send those to `POST /retry`.
4. Until the migration ran, a create for an in-flight request is still safe: Oracle is asked for the opportunity Name before every create.

### Rollback to CCD's in-process flow
1. `pm2 stop onesify-opportunity`.
2. `node scripts/export-ccd.js` (dry run), then `--apply`. This copies the service's CCD records back into `ccd_opportunity` with the same rules, so the in-process flow can finish what the service started.
3. Set CCD's `USE_OPPORTUNITY_SERVICE=false` and restart CCD.
