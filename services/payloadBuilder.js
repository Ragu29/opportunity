const moment = require("moment");
const { httpError, clean, round2 } = require("./util");

// pure helpers that build the Oracle CRM payloads (no DB / HTTP). Every product specific value comes from the
// product config (config/products/<code>.js); the Oracle field names and the revenue math are the same for all products.

// "20000" / "PR20000" -> "PR20000"
const proposalId = (product, reqId) => {
  const id = clean(reqId);
  const prefix = product.proposalPrefix;
  return id.toUpperCase().startsWith(prefix.toUpperCase()) ? `${prefix}${id.slice(prefix.length)}` : `${prefix}${id}`;
};

const opportunityName = (product, reqId) => `${product.namePrefix}${clean(reqId)}`;

// request created date -> "YYYY-MM-DD"; never falls back to today
const effectiveDate = (createdDate) => {
  const date = createdDate ? moment(createdDate instanceof Date ? createdDate : new Date(createdDate)) : null;
  if (!date || !date.isValid()) {
    throw httpError(400, "requestCreatedDate is missing or invalid");
  }
  return date.format("YYYY-MM-DD");
};

// { contractYears: 2 } -> 2; { contractPeriod: "1 Year" } -> 1, "2 Years" -> 2, "3 Months" -> 0.25
const contractYears = ({ contractYears: years, contractPeriod } = {}) => {
  if (clean(years) !== "") {
    const value = Number(years);
    if (!(value > 0)) throw httpError(400, `Unsupported contractYears: ${years}`);
    return value;
  }
  const match = clean(contractPeriod).match(/^(\d+(?:\.\d+)?)\s*(year|month)s?$/i);
  const value = match ? Number(match[1]) : 0;
  if (!match || !(value > 0)) {
    throw httpError(400, `Unsupported contractPeriod: ${contractPeriod}`);
  }
  return match[2].toLowerCase() === "year" ? value : value / 12;
};

// ARC / OTC must be present and >= 0 (0 is a valid zero-price plan; missing is not)
const amount = (value, label, group) => {
  const num = clean(value) === "" ? NaN : Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw httpError(400, `${label} missing or invalid for productGroup: ${group}`);
  }
  return num;
};

// one revenue line per request line { productGroup, quantity, totalArc, totalOtc } (totals already rate x quantity)
// UnitPrice = ARC + OTC of the line (line totals for all its links), TCV_c = OTC + ARC x contract years,
// Quantity always 1 (one revenue line per product group carries the whole line value; the request quantity only
// decides whether the line is sent - quantity 0 is skipped)
const buildChildRevenue = (product, lines, contract) => {
  const years = contractYears(contract);
  const childRevenue = [];
  for (const line of lines || []) {
    const group = line && line.productGroup;
    const quantity = Number(line && line.quantity);
    if (!Number.isInteger(quantity) || quantity < 0) {
      throw httpError(400, `Invalid quantity for productGroup: ${group}`);
    }
    if (quantity === 0) continue;
    const prodGroupId = product.prodGroupIds[group];
    if (!prodGroupId) {
      throw httpError(400, `No ProdGroupId configured for productGroup: ${group} (product ${product.productCode})`);
    }
    const arc = amount(line.totalArc, "totalArc", group);
    const otc = amount(line.totalOtc, "totalOtc", group);
    childRevenue.push({
      ProdGroupId: prodGroupId,
      UnitPrice: round2(arc + otc),
      TCV_c: round2(otc + arc * years),
      Quantity: 1,
    });
  }
  if (!childRevenue.length) {
    throw httpError(400, "No line with a valid quantity on the request");
  }
  return childRevenue;
};

// contact person -> Oracle contact create payload
const buildContactPayload = (product, { contact, accountPartyId }) => {
  const mobile = clean(contact.mobile);
  return {
    FirstName: clean(contact.firstName),
    LastName: clean(contact.lastName),
    Type: product.contact.type,
    AccountPartyId: clean(accountPartyId),
    MobileCountryCode: product.contact.countryCode,
    MobileNumber: mobile,
    EmailAddress: clean(contact.email),
    WorkPhoneCountryCode: product.contact.countryCode,
    WorkPhoneNumber: mobile,
  };
};

const requireIds = (label, values) => {
  for (const [key, value] of Object.entries(values)) {
    if (!clean(value) || clean(value) === "-") {
      throw httpError(400, `${label}: ${key} is required`);
    }
  }
};

const buildOpportunityPayload = (product, { reqId, ownerResourcePartyId, targetPartyId, keyContactId, effectiveDate: date, childRevenue }) => {
  requireIds("Opportunity payload", { reqId, ownerResourcePartyId, targetPartyId, keyContactId, effectiveDate: date });
  if (!Array.isArray(childRevenue) || !childRevenue.length) {
    throw httpError(400, "Opportunity payload: ChildRevenue is required");
  }
  return {
    ProposalId_c: proposalId(product, reqId),
    SalesMethodId: product.salesMethodId,
    SalesStageId: product.stages.qualifiedLead,
    Name: opportunityName(product, reqId),
    OwnerResourcePartyId: clean(ownerResourcePartyId),
    TargetPartyId: clean(targetPartyId),
    XXSI_OptyLeadBU_c: product.optyLeadBU,
    KeyContactId: clean(keyContactId),
    OpportunityTypeCode: product.opportunityTypeCode,
    EffectiveDate: date,
    ChildRevenue: childRevenue,
  };
};

// Oracle create response -> { opportunityId, opportunityNumber }; null when either is missing
const extractOpportunity = (data) => {
  const opportunityId = clean(data && data.OptyId);
  const opportunityNumber = clean(data && data.OptyNumber);
  return opportunityId && opportunityNumber ? { opportunityId, opportunityNumber } : null;
};

// ---------- stage 2: sales order (quote "In Progress") ----------
const SALES_ORDER_STATUS = "In Progress";
const SALES_ORDER_VERSION = 1;

const quoteValidityDate = (product, inProgressDate) => moment(inProgressDate).add(product.quoteValidityDays, "days").format("YYYY-MM-DD");

// one sales order line per opportunity revenue line: Amount = UnitPrice (ARC + OTC of the line),
// OrderTotal = sum of Amount (ARC + OTC of the request, = POValue_c), QuoteTCV_c = sum of TCV_c
const buildSalesOrderPayload = (product, { reqId, opportunityId, soldCustomerPartyId, childRevenue, inProgressDate }) => {
  requireIds("Sales order payload", { reqId, opportunityId, soldCustomerPartyId });
  if (!Array.isArray(childRevenue) || !childRevenue.length) {
    throw httpError(400, "Sales order payload: opportunity revenue lines are required");
  }
  const partyId = Number(soldCustomerPartyId);
  if (!Number.isSafeInteger(partyId)) {
    throw httpError(400, `Sales order payload: invalid soldCustomerPartyId ${soldCustomerPartyId}`);
  }
  const optyId = clean(opportunityId);
  const lines = childRevenue.map((line, index) => ({
    OptyId: optyId,
    InventoryOrgId: line.ProdGroupId,
    ProdGroupId_c: line.ProdGroupId,
    Quantity: line.Quantity, // 1, from the revenue line
    Amount: line.UnitPrice,
    ExternalOrderLineNumber: index + 1,
    CurrencyCode: product.currency,
    ProductType_c: product.productType,
    TCV_c: line.TCV_c,
    PricingModel_c: product.pricingModel,
    LineSource_c: product.source,
    MarginPercentage_c: null,
    OEM_c: null,
    NoOfRacks_c: null,
    TotalPowerDensityInKW_c: null,
    RFSDate_c: null,
    DataCenterLocation_c: null,
  }));
  return {
    CurrencyCode: product.currency,
    Name: opportunityName(product, reqId),
    OptyId: optyId,
    OrderTotal: round2(lines.reduce((sum, l) => sum + l.Amount, 0)),
    QuoteTCV_c: round2(lines.reduce((sum, l) => sum + l.TCV_c, 0)),
    SoldCustomerPartyId: partyId,
    XXSF_QuoteNumber_c: clean(reqId),
    VersionNumber: SALES_ORDER_VERSION,
    SourceInternalSystem_c: product.source,
    Status: SALES_ORDER_STATUS,
    QuoteValidityDate_c: quoteValidityDate(product, inProgressDate),
    SalesOrderLine: lines,
  };
};

const ORDER_HEADER_ID_FIELD = "OrderHeaderId";
const extractSalesOrder = (data) => {
  const orderHeaderId = clean(data && data[ORDER_HEADER_ID_FIELD]);
  return orderHeaderId ? { orderHeaderId } : null;
};

// ---------- stages 3 + 7: sales order status (PATCH salesOrders/{orderHeaderId}); exact Oracle LOV values ----------
const PROPOSAL_APPROVED_STATUS = "Proposal Approved";
const ORDER_TO_ERP_STATUS = "Order To ERP";
const buildProposalApprovedPayload = () => ({ Status: PROPOSAL_APPROVED_STATUS });
const buildOrderToErpPayload = () => ({ Status: ORDER_TO_ERP_STATUS });

// ---------- stage 4: proposal submitted (PATCH opportunities/{opportunityNumber}) ----------
const OPPORTUNITY_FIELDS = "SalesMethodId,SalesStageId,Name,OwnerResourcePartyId,TargetPartyId,XXSI_OptyLeadBU_c,KeyContactId,OptyNumber,OptyId";

const buildProposalSubmittedPayload = (product, date) => {
  const day = moment(date).format("YYYY-MM-DD");
  return {
    XXSF_ProposalSubmissionDate_c: day,
    SalesMethodId: product.salesMethodId,
    SalesStageId: product.stages.proposalSubmitted,
    EffectiveDate: day,
  };
};

// ---------- stage 7: PO received (same PATCH), after the signed document is attached ----------
// { contractYears: 2 } -> "2 Years", { contractPeriod: "1 Year" } -> "1 Year" (as the product sent it)
const contractPeriodText = (contract = {}) => {
  if (clean(contract.contractPeriod)) return clean(contract.contractPeriod);
  const years = contractYears(contract);
  return `${years} ${years === 1 ? "Year" : "Years"}`;
};

// PO details sent with /order-placed: { number, date: "YYYY-MM-DD", value?, contractPeriod? } -> normalized
// (400 on anything invalid). The product reads them from its own quote when the order is placed.
const parsePoDetails = (po) => {
  if (!po || typeof po !== "object") throw httpError(400, "po must be an object { number, date, value?, contractPeriod? }");
  const number = clean(po.number);
  if (!number) throw httpError(400, "po.number is required");
  const date = clean(po.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !moment(date, "YYYY-MM-DD", true).isValid()) {
    throw httpError(400, `po.date must be YYYY-MM-DD: ${po.date}`);
  }
  const parsed = { number, date };
  if (clean(po.value) !== "") {
    const value = Number(po.value);
    if (!Number.isFinite(value) || value < 0) throw httpError(400, `Invalid po.value: ${po.value}`);
    parsed.value = round2(value);
  }
  if (clean(po.contractPeriod)) {
    contractYears({ contractPeriod: po.contractPeriod }); // "1 Year", "2 Years", "6 Months" - 400 otherwise
    parsed.contractPeriod = clean(po.contractPeriod);
  }
  return parsed;
};

// ARC + OTC of the request: sum of totalArc + totalOtc over its lines (lines with quantity 0 are not on the opportunity)
const arcPlusOtc = (lines) =>
  round2(
    (lines || [])
      .filter((line) => line && Number(line.quantity) > 0)
      .reduce((sum, line) => sum + Number(line.totalArc || 0) + Number(line.totalOtc || 0), 0)
  );

// PO value / contract period: the ones sent with /order-placed (the product's quote at order time), else ARC + OTC
// and the contract period of the /create request
const buildPoReceivedPayload = (product, { po, contract, lines }) => {
  if (!po || !clean(po.number) || !clean(po.date)) {
    throw httpError(400, "PO received payload: PO number and date are required (send po with /order-placed)");
  }
  const value = po.value !== undefined ? po.value : arcPlusOtc(lines);
  return {
    PONumber_c: clean(po.number),
    PODate_c: clean(po.date),
    POValue_c: String(value),
    ContractPeriod_c: clean(po.contractPeriod) || contractPeriodText(contract),
    AttachmentType_c: product.po.attachmentType,
    SalesStageId: product.stages.poReceived,
  };
};

// ---------- stages 5 + 6: proposal document / signed document as opportunity attachment (same API) ----------
// spec = product.proposalDocument (stage 5, Title "Others") or product.attachment (stage 6, signed order)
const ATTACHMENT_CONTENT_TYPE = "application/pdf";
const attachmentFileName = (product, reqId, spec = product.attachment) => `${spec.filePrefix}${clean(reqId)}.pdf`;
const isPdf = (buffer) => Buffer.isBuffer(buffer) && buffer.length > 4 && buffer.subarray(0, 4).toString() === "%PDF";

const buildAttachmentPayload = (product, { reqId, document, spec = product.attachment }) => {
  if (!clean(reqId)) {
    throw httpError(400, "Attachment payload: reqId is required");
  }
  if (!isPdf(document)) {
    throw httpError(400, `Attachment payload: document ${attachmentFileName(product, reqId, spec)} is not a PDF`);
  }
  return {
    FileName: attachmentFileName(product, reqId, spec),
    UploadedFileContentType: ATTACHMENT_CONTENT_TYPE,
    Title: spec.title,
    FileContents: document.toString("base64"),
  };
};

const extractAttachment = (data) => clean(data && (data.AttachedDocumentId || data.DocumentId)) || null;

// ---------- drop: quote cancel + opportunity DROPPED ----------
const QUOTE_CANCELLED_STATUS = "Cancelled";
const OPPORTUNITY_DROPPED_STATUS = "DROPPED";
const buildQuoteCancelPayload = () => ({ Status: QUOTE_CANCELLED_STATUS });
const buildOpportunityDropPayload = (product) => ({
  StatusCode: OPPORTUNITY_DROPPED_STATUS,
  PrimaryReason_c: product.drop.reason,
  ReasonWonLostCode: product.drop.reason,
});

module.exports = {
  proposalId,
  opportunityName,
  effectiveDate,
  contractYears,
  buildChildRevenue,
  buildContactPayload,
  buildOpportunityPayload,
  extractOpportunity,
  quoteValidityDate,
  buildSalesOrderPayload,
  ORDER_HEADER_ID_FIELD,
  extractSalesOrder,
  PROPOSAL_APPROVED_STATUS,
  ORDER_TO_ERP_STATUS,
  buildProposalApprovedPayload,
  buildOrderToErpPayload,
  OPPORTUNITY_FIELDS,
  buildProposalSubmittedPayload,
  contractPeriodText,
  arcPlusOtc,
  parsePoDetails,
  buildPoReceivedPayload,
  ATTACHMENT_CONTENT_TYPE,
  attachmentFileName,
  isPdf,
  buildAttachmentPayload,
  extractAttachment,
  QUOTE_CANCELLED_STATUS,
  OPPORTUNITY_DROPPED_STATUS,
  buildQuoteCancelPayload,
  buildOpportunityDropPayload,
};
