const { state, reset, calls, ok, oracleError, timeout, PDF, createBody, PO, PROPOSAL, PROPOSAL_PDF, logs } = require("./helpers");
const { test, describe, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const moment = require("moment");
const { app, BASE_PATH } = require("../app");
const flow = require("../services/flow");
const S = require("../services/status");

let server;
let base;
before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}${BASE_PATH}/opportunity`;
});
after(() => server.close());
beforeEach(() => {
  reset();
  logs.length = 0;
});

const call = async (method, path, body, key = "ccd-key") => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(key ? { "x-api-key": key } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const record = (reqId = "20000") => state.opportunities.docs.find((d) => d.productCode === "CCD" && d.reqId === reqId);
const events = () => state.callbacks.map((c) => c.body.event);

describe("auth", () => {
  test("no key -> 401, wrong key -> 401", async () => {
    assert.equal((await call("POST", "/create", createBody(), null)).status, 401);
    assert.equal((await call("POST", "/create", createBody(), "nope")).status, 401);
  });
  test("a product key cannot act on another product -> 403", async () => {
    const res = await call("POST", "/create", createBody(), "ccc-key");
    assert.equal(res.status, 403);
    assert.equal((await call("GET", "/CCD/20000", null, "ccc-key")).status, 403);
  });
});

describe("create", () => {
  test("invalid request -> 400 before any Oracle call", async () => {
    const res = await call("POST", "/create", createBody({ customer: { oscPartyNo: "1" } }));
    assert.equal(res.status, 400);
    assert.match(res.body.message, /customer.oscPartyId is required/);
    const bad = await call("POST", "/create", createBody({ lines: [{ productGroup: "Copper", quantity: 1, totalArc: 1, totalOtc: 1 }] }));
    assert.equal(bad.status, 400);
    assert.equal(state.oracleCalls.length, 0);
  });

  test("disabled product -> 400", async () => {
    const res = await call("POST", "/create", createBody({ productCode: "CCC" }), "ccc-key");
    assert.equal(res.status, 400);
    assert.match(res.body.message, /not enabled/);
  });

  test("202, then stage 1 + 2 in the background; callbacks and created mail; stages 3-8 wait for order placed", async () => {
    const res = await call("POST", "/create", createBody());
    assert.equal(res.status, 202);
    await flow.settled();

    // Oracle is asked for the opportunity Name before it is created
    assert.deepEqual(state.oracleCalls.map((c) => c.name), ["findOpportunity", "accountTeam", "contact", "opportunity", "salesOrder"]);
    assert.equal(calls("findOpportunity")[0].url.includes(encodeURIComponent("Name='OSP_crossconnect_20000'")), true);
    const opportunity = calls("opportunity")[0].data;
    assert.equal(opportunity.Name, "OSP_crossconnect_20000");
    assert.equal(opportunity.OwnerResourcePartyId, "300000625001288");
    assert.equal(opportunity.TargetPartyId, "300000619458508");
    assert.equal(opportunity.KeyContactId, "300000677528520");
    assert.equal(opportunity.EffectiveDate, moment(new Date("2026-10-20T05:00:00.000Z")).format("YYYY-MM-DD"));
    assert.equal(calls("contact")[0].data.AccountPartyId, "300000619458508");

    const doc = record();
    assert.equal(doc.opportunityId, "300000999000111");
    assert.equal(doc.opportunityNumber, "OPP-5001");
    assert.equal(doc.orderHeaderId, "300000888000111");
    assert.equal(doc.salesOrderStatus, S.CREATED);
    assert.equal(doc.flowLockOwner, undefined, "flow lock released");

    assert.deepEqual(events(), ["opportunity.created", "salesOrder.created"]);
    assert.equal(state.callbacks[0].url, "https://ccd.test/callback");
    assert.equal(state.callbacks[0].headers.Authorization, "Bearer cb-token");
    assert.equal(state.callbacks[0].body.opportunityNumber, "OPP-5001");
    assert.equal(state.mails.length, 1);
    assert.match(state.mails[0].subject, /^CCD opportunity and sales order created/);
    assert.deepEqual(state.mails[0].to, ["ops@example.com"]);

    const status = await call("GET", "/CCD/20000");
    assert.equal(status.status, 200);
    assert.equal(status.body.data.orderHeaderId, "300000888000111");
    assert.equal(status.body.data.orderPlaced, false);
  });

  test("create again for the same request -> no second opportunity in Oracle", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    await call("POST", "/create", createBody());
    await flow.settled();
    assert.equal(calls("opportunity").length, 1);
    assert.equal(calls("salesOrder").length, 1);
  });

  test("Oracle 4xx on the opportunity: retried, lock released, one failure mail + failed callback, payload kept", async () => {
    state.oracle.opportunity = () => oracleError(400, { detail: "bad" });
    await call("POST", "/create", createBody());
    await flow.settled();
    assert.equal(calls("opportunity").length, 3);
    assert.equal(calls("contact").length, 1, "contact created once and reused on retries");
    const doc = record();
    assert.equal(doc.opportunityStatus, undefined);
    assert.equal(doc.opportunityError.api, "opportunity");
    assert.equal(state.mails.length, 1);
    assert.match(state.mails[0].subject, /CCD opportunity creation failed/);
    assert.deepEqual(events(), ["failed"]);
  });

  test("timeout on the opportunity POST: next attempt finds it in Oracle and saves it, never posts twice", async () => {
    // Oracle created it, but the answer never arrived
    let createdInOracle = false;
    state.oracle.opportunity = () => {
      createdInOracle = true;
      return timeout();
    };
    state.oracle.findOpportunity = () =>
      ok({ items: createdInOracle ? [{ OptyId: 555, OptyNumber: "OPP-555", Name: "OSP_crossconnect_20000" }] : [] });
    await call("POST", "/create", createBody());
    await flow.settled();
    assert.equal(calls("opportunity").length, 1);
    assert.equal(calls("findOpportunity").length, 2, "before the first POST, then before the retry");
    assert.equal(record().opportunityNumber, "OPP-555");
    assert.equal(calls("salesOrder").length, 1);
  });

  test("opportunity already in Oracle before the first create (e.g. made by CCD's in-process flow, not migrated): saved, never posted", async () => {
    state.oracle.findOpportunity = () => ok({ items: [{ OptyId: 777, OptyNumber: "OPP-777", Name: "OSP_crossconnect_20000" }] });
    await call("POST", "/create", createBody());
    await flow.settled();
    assert.equal(calls("opportunity").length, 0);
    assert.equal(calls("contact").length, 0);
    assert.equal(record().opportunityId, "777");
    assert.equal(record().opportunityNumber, "OPP-777");
    assert.equal(calls("salesOrder").length, 1, "the flow continues with the found opportunity");
    assert.equal(record().createPending, undefined, "create run finished");
  });

  test("lookup before create fails (Oracle down): retried, then created once", async () => {
    let lookups = 0;
    state.oracle.findOpportunity = () => (++lookups === 1 ? oracleError(503, "unavailable") : ok({ items: [] }));
    await call("POST", "/create", createBody());
    await flow.settled();
    assert.equal(lookups, 2);
    assert.equal(calls("opportunity").length, 1);
    assert.equal(record().opportunityNumber, "OPP-5001");
  });

  test("two opportunities with the same Name in Oracle: nothing created, failure mail (reconcile by hand)", async () => {
    const item = (id) => ({ OptyId: id, OptyNumber: `OPP-${id}`, Name: "OSP_crossconnect_20000" });
    state.oracle.findOpportunity = () => ok({ items: [item(1), item(2)] });
    await call("POST", "/create", createBody());
    await flow.settled();
    assert.equal(calls("opportunity").length, 0);
    assert.equal(calls("findOpportunity").length, 1, "ambiguous lookup is not retried");
    assert.match(state.mails[0].subject, /CCD opportunity creation failed/);
    assert.deepEqual(events(), ["failed"]);
    assert.equal(record().createPending, undefined, "failed run finished, not resumed on restart");
  });

  test("same contact (name, mobile, email) on another request of the account -> reused, not created again", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    state.oracle.opportunity = () => ok({ OptyId: 2, OptyNumber: "OPP-2" });
    await call("POST", "/create", createBody({ reqId: "20001", contact: { firstName: " asha ", lastName: "k", mobile: "+91 98765 43210", email: "asha@example.com" } }));
    await flow.settled();
    assert.equal(calls("contact").length, 1);
    assert.equal(record("20001").keyContactStatus, S.KEY_CONTACT_EXISTING);
    assert.equal(record("20001").keyContactReusedFrom, "CCD/20000");
  });
});

describe("order placed", () => {
  test("with a Base64 signed document: stages 3-8, document attached then removed, completed callback + mail", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    const res = await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: PO, proposalDocument: PROPOSAL, attachment: { base64: PDF.toString("base64") } });
    assert.equal(res.status, 202);
    assert.equal(res.body.data.started, true);
    await flow.settled();

    assert.deepEqual(
      state.oracleCalls.map((c) => c.name).slice(5),
      ["approval", "submission", "proposalAttachment", "attachment", "poReceived", "orderToErp"]
    );
    const proposal = calls("proposalAttachment")[0];
    assert.equal(proposal.url, "https://oracle.test/salesApi/resources/11.12.1.0/opportunities/OPP-5001/child/Attachment");
    assert.equal(proposal.method.toLowerCase(), "post");
    assert.deepEqual(
      { ...proposal.data, FileContents: Buffer.from(proposal.data.FileContents, "base64").toString() },
      { FileName: "CCD-PR-20000.pdf", UploadedFileContentType: "application/pdf", Title: "Others", FileContents: PROPOSAL_PDF.toString() }
    );
    assert.equal(record().proposalAttachmentStatus, S.UPLOADED);
    assert.equal(record().proposalAttachmentDocumentId, "300000777000555");
    const poReceived = calls("poReceived")[0];
    assert.match(poReceived.url, /\/crmRestApi\/resources\/11\.13\.18\.05\/opportunities\/OPP-5001\?onlyData=true&fields=/);
    assert.equal(poReceived.method.toLowerCase(), "patch");
    assert.deepEqual(poReceived.data, {
      PONumber_c: "2000",
      PODate_c: "2026-09-24",
      POValue_c: "2500",
      ContractPeriod_c: "1 Year",
      AttachmentType_c: "PO",
      SalesStageId: "300000677571124",
    });
    const attachment = calls("attachment")[0];
    assert.match(attachment.url, /opportunities\/OPP-5001\/child\/Attachment$/);
    assert.equal(attachment.data.FileName, "CCD-SO-20000.pdf");
    assert.equal(Buffer.from(attachment.data.FileContents, "base64").toString(), PDF.toString());
    const doc = record();
    assert.equal(doc.orderToErpStatus, S.SENT_TO_ERP);
    assert.equal(doc.attachmentStatus, S.UPLOADED);
    assert.equal(state.documents.docs.length, 0, "Base64 copy removed once attached");
    assert.equal(events().at(-1), "flow.completed");
    assert.match(state.mails.at(-1).subject, /CCD opportunity creation successful/);
  });

  test("order placed before the opportunity exists: flag kept, stages 3-8 run right after create", async () => {
    const res = await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: PO, proposalDocument: PROPOSAL, attachment: { base64: PDF.toString("base64") } });
    assert.equal(res.body.data.started, false);
    await call("POST", "/create", createBody());
    await flow.settled();
    assert.equal(record().orderToErpStatus, S.SENT_TO_ERP);
    assert.equal(calls("opportunity").length, 1);
  });

  test("signed document by URL: only allowed hosts", async () => {
    const bad = await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: PO, proposalDocument: PROPOSAL, attachment: { url: "https://evil.test/x.pdf" } });
    assert.equal(bad.status, 400);
    await call("POST", "/create", createBody());
    await flow.settled();
    await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: PO, proposalDocument: PROPOSAL, attachment: { url: "https://docs.test/onesify/docusign/api/v1/view/signed-file/CCD-SO-20000" } });
    await flow.settled();
    assert.equal(calls("signedFile").length, 1);
    assert.equal(record().orderToErpStatus, S.SENT_TO_ERP);
  });

  test("no proposal document: stage 5 fails with a mail; the signed document waits; order-placed again with it finishes", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: PO, attachment: { base64: PDF.toString("base64") } });
    await flow.settled();
    assert.equal(record().proposalSubmissionStatus, S.SUBMITTED);
    assert.equal(record().proposalAttachmentStatus, undefined);
    assert.equal(calls("attachment").length, 0, "signed document waits for the proposal document");
    assert.match(state.mails.at(-1).subject, /proposal document upload failed/);
    assert.equal(events().at(-1), "failed");

    await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", proposalDocument: PROPOSAL });
    await flow.settled();
    assert.equal(record().orderToErpStatus, S.SENT_TO_ERP);
    assert.equal(calls("proposalAttachment").length, 1);
    assert.equal(calls("attachment").length, 1, "signed document kept from the first call");
    assert.equal(state.documents.docs.length, 0, "both Base64 copies removed once attached");
  });

  test("invalid proposal document -> 400", async () => {
    const res = await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", proposalDocument: { base64: Buffer.from("not a pdf").toString("base64") } });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /proposalDocument.base64 is not a PDF/);
  });

  test("no signed document: stage 6 fails with a mail; order-placed again with the document finishes the flow", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: PO, proposalDocument: PROPOSAL });
    await flow.settled();
    assert.equal(record().proposalAttachmentStatus, S.UPLOADED);
    assert.equal(record().attachmentStatus, undefined);
    assert.equal(calls("poReceived").length, 0, "PO received waits for the document");
    assert.match(state.mails.at(-1).subject, /PO document upload failed/);
    assert.equal(events().at(-1), "failed");

    await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: PO, proposalDocument: PROPOSAL, attachment: { base64: PDF.toString("base64") } });
    await flow.settled();
    assert.equal(record().orderToErpStatus, S.SENT_TO_ERP);
    assert.equal(calls("approval").length, 1, "done stages are not repeated");
  });

  test("no PO details: stage 7 fails after the document is attached; order-placed again with po finishes the flow", async () => {
    await call("POST", "/create", createBody({ contractPeriod: "2 Years" }));
    await flow.settled();
    await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", proposalDocument: PROPOSAL, attachment: { base64: PDF.toString("base64") } });
    await flow.settled();
    assert.equal(record().attachmentStatus, S.UPLOADED);
    assert.equal(record().poReceivedStatus, undefined);
    assert.equal(calls("poReceived").length, 0);
    assert.match(state.mails.at(-1).subject, /PO received update failed/);

    await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: { number: "PO-77", date: "2026-10-01" } });
    await flow.settled();
    assert.equal(record().orderToErpStatus, S.SENT_TO_ERP);
    assert.equal(calls("attachment").length, 1, "document not attached twice");
    // no po.value: ARC 2000 + OTC 500 (not the 2-year TCV 4500)
    assert.equal(calls("poReceived")[0].data.POValue_c, "2500");
    assert.equal(calls("poReceived")[0].data.ContractPeriod_c, "2 Years");
    assert.equal(calls("poReceived")[0].data.PONumber_c, "PO-77");
  });

  test("invalid PO details -> 400", async () => {
    const bad = await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: { number: "1", date: "24-09-2026" } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.message, /po.date/);
    const noNumber = await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: { date: "2026-09-24" } });
    assert.equal(noNumber.status, 400);
    const badPeriod = await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: { number: "1", date: "2026-09-24", contractPeriod: "forever" } });
    assert.equal(badPeriod.status, 400);
  });

  test("PO value and contract period sent from the product's quote are used as sent in PO Received", async () => {
    await call("POST", "/create", createBody({ contractPeriod: "1 Year" }));
    await flow.settled();
    await call("POST", "/order-placed", {
      productCode: "CCD",
      reqId: "20000",
      proposalDocument: PROPOSAL,
      attachment: { base64: PDF.toString("base64") },
      po: { number: "PO-9", date: "2026-11-30", value: 2500, contractPeriod: "2 Years" },
    });
    await flow.settled();
    assert.deepEqual(calls("poReceived")[0].data, {
      PONumber_c: "PO-9",
      PODate_c: "2026-11-30",
      POValue_c: "2500",
      ContractPeriod_c: "2 Years",
      AttachmentType_c: "PO",
      SalesStageId: "300000677571124",
    });
  });

  test("PO value differs from the sales order OrderTotal: PO Received not sent, no retry, failure mail; fixed value finishes", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    assert.equal(record().salesOrderPayload.OrderTotal, 2500);
    await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", proposalDocument: PROPOSAL, attachment: { base64: PDF.toString("base64") }, po: { ...PO, value: 3000 } });
    await flow.settled();
    assert.equal(record().attachmentStatus, S.UPLOADED);
    assert.equal(calls("poReceived").length, 0, "PO Received not sent to Oracle");
    assert.equal(calls("orderToErp").length, 0);
    assert.equal(record().poReceivedStatus, undefined);
    const mail = state.mails.at(-1);
    assert.match(mail.subject, /PO received update failed/);
    assert.ok(mail.html.includes("does not match the sales order (Quote In Progress) OrderTotal 2500"));
    assert.equal(logs.filter((l) => /STOPPED: PO value/.test(l.message)).length, 1, "not retried");
    assert.equal(events().at(-1), "failed");
    assert.ok(logs.some((l) => /STOPPED: PO value 3000 does not match OrderTotal 2500/.test(l.message)));

    await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: PO });
    await flow.settled();
    assert.equal(calls("poReceived").length, 1);
    assert.equal(record().orderToErpStatus, S.SENT_TO_ERP);
  });

  test("sales order payload not stored (found in Oracle / reconciled): OrderTotal read from Oracle", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    delete record().salesOrderPayload;
    state.oracle.getSalesOrderTotal = () => ok({ OrderHeaderId: 300000888000111, OrderTotal: 2500 });
    await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", proposalDocument: PROPOSAL, attachment: { base64: PDF.toString("base64") }, po: PO });
    await flow.settled();
    assert.equal(calls("getSalesOrderTotal").length, 1);
    assert.ok(calls("getSalesOrderTotal")[0].url.endsWith("/salesOrders/300000888000111?onlyData=true&fields=OrderHeaderId,OrderTotal"));
    assert.equal(record().orderToErpStatus, S.SENT_TO_ERP);
  });

  test("two triggers at once run the stages once (flow lock)", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    await call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", po: PO, proposalDocument: PROPOSAL, attachment: { base64: PDF.toString("base64") } });
    await call("POST", "/retry", { productCode: "CCD", reqId: "20000" });
    await flow.settled();
    assert.equal(calls("approval").length, 1);
    assert.equal(calls("attachment").length, 1);
    assert.equal(calls("orderToErp").length, 1);
  });

  test("two runs started at the same moment: the second only asks the first to run again", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    record().orderPlaced = true;
    record().poDetails = PO;
    state.documents.docs.push({ productCode: "CCD", reqId: "20000", contentBase64: PDF.toString("base64"), proposalBase64: PROPOSAL.base64 });
    const product = require("../config/products").getProductConfig("CCD");
    flow.startFlow(product, "20000");
    flow.startFlow(product, "20000");
    await flow.settled();
    assert.ok(logs.some((l) => /another run is active/.test(l.message)));
    assert.equal(calls("approval").length, 1);
    assert.equal(calls("orderToErp").length, 1);
    assert.equal(record().flowLockOwner, undefined);
    assert.equal(record().flowRerun, undefined);
  });
});

describe("drop", () => {
  const oldOpportunity = async ({ orderPlaced = false } = {}) => {
    await call("POST", "/create", createBody());
    await flow.settled();
    Object.assign(record(), { opportunityCreatedDate: moment().subtract(100, "days").format("YYYY-MM-DD") });
    if (orderPlaced) record().orderPlaced = true;
  };

  test("candidates list, then quote cancelled + opportunity dropped, dropped callback + mail", async () => {
    await oldOpportunity();
    const candidates = await call("GET", "/drop-candidates/CCD");
    assert.deepEqual(candidates.body.data.candidates.map((c) => c.reqId), ["20000"]);

    const res = await call("POST", "/drop", { productCode: "CCD", reqId: "20000", requestStatus: "Draft" });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.result, "dropped");
    assert.deepEqual(state.oracleCalls.map((c) => c.name).slice(-2), ["quoteCancel", "opportunityDrop"]);
    assert.equal(record().opportunityDropStatus, S.DROPPED);
    assert.equal(events().at(-1), "dropped");
    assert.match(state.mails.at(-1).subject, /CCD opportunity dropped/);

    assert.equal((await call("POST", "/drop", { productCode: "CCD", reqId: "20000" })).body.data.result, "already_dropped");
    assert.equal((await call("GET", "/drop-candidates/CCD")).body.data.candidates.length, 0);
  });

  test("not dropped when too recent or the order is placed", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    const recent = await call("POST", "/drop", { productCode: "CCD", reqId: "20000" });
    assert.equal(recent.status, 409);
    assert.match(recent.body.message, /not more than 90 days ago/);
    record().opportunityCreatedDate = moment().subtract(100, "days").format("YYYY-MM-DD");
    record().orderPlaced = true;
    const placed = await call("POST", "/drop", { productCode: "CCD", reqId: "20000" });
    assert.match(placed.body.message, /order already placed/);
    assert.equal(calls("quoteCancel").length, 0);
  });
});

describe("save (reconcile)", () => {
  test("saves ids found in Oracle; a different opportunityId -> 409", async () => {
    const res = await call("POST", "/save", { productCode: "CCD", reqId: "30000", opportunityId: "1", opportunityNumber: "OPP-1" });
    assert.equal(res.status, 200);
    assert.equal(record("30000").opportunityStatus, S.CREATED);
    const conflict = await call("POST", "/save", { productCode: "CCD", reqId: "30000", opportunityId: "2", opportunityNumber: "OPP-2" });
    assert.equal(conflict.status, 409);
  });
});

describe("process log per request", () => {
  const requestLog = require("../services/requestLog");

  test("lines tagged PRODUCT/reqId are stored and returned oldest first; other tags are not stored", async () => {
    await requestLog.record({ reqId: "CCD/20000", level: "info", message: "create_opportunity -- CCD/20000 -- Oracle request: POST .../opportunities" });
    await requestLog.record({ reqId: "CCD/20000", level: "error", message: "po_received -- CCD/20000 -- STOPPED: PO value 3000 does not match OrderTotal 2500" });
    await requestLog.record({ reqId: "CCD/20001", level: "info", message: "another request" });
    await requestLog.record({ reqId: "v1/health", level: "info", message: "GET /health" });
    await requestLog.record({ level: "info", message: "Startup" });
    assert.equal(state.logs.docs.length, 3, "health check / startup lines are not per request");

    const res = await call("GET", "/logs/CCD/20000");
    assert.equal(res.status, 200);
    assert.equal(res.body.data.count, 2);
    assert.deepEqual(res.body.data.lines.map((l) => l.level), ["info", "error"]);
    assert.match(res.body.data.lines[1].message, /STOPPED: PO value 3000/);
  });

  test("needs the product key", async () => {
    assert.equal((await call("GET", "/logs/CCD/20000", undefined, null)).status, 401);
  });
});

describe("new APIs failing: failure mail, and the next API is not called", () => {
  const orderPlaced = (extra = {}) =>
    call("POST", "/order-placed", { productCode: "CCD", reqId: "20000", proposalDocument: PROPOSAL, attachment: { base64: PDF.toString("base64") }, po: PO, ...extra });

  test("stage 5 proposal document: Oracle rejects it -> failure mail + failed callback; stages 6-8 not called", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    state.oracle.proposalAttachment = () => oracleError(400, { title: "Invalid attachment" });
    await orderPlaced();
    await flow.settled();
    assert.equal(calls("proposalAttachment").length, 3, "retried like every stage, then given up");
    assert.equal(calls("attachment").length, 0, "signed document not sent");
    assert.equal(calls("poReceived").length, 0);
    assert.equal(calls("orderToErp").length, 0);
    assert.match(state.mails.at(-1).subject, /proposal document upload failed/);
    assert.equal(events().at(-1), "failed");
    assert.equal(state.callbacks.at(-1).body.stage, "proposalAttachment");
  });

  test("stage 5 proposal document: Oracle down -> retried, then failure mail; stages 6-8 not called", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    state.oracle.proposalAttachment = () => oracleError(503, "down");
    state.oracle.findAttachment = () => oracleError(503, "down");
    await orderPlaced();
    await flow.settled();
    assert.equal(calls("attachment").length, 0);
    assert.equal(calls("poReceived").length, 0);
    assert.equal(calls("orderToErp").length, 0);
    assert.match(state.mails.at(-1).subject, /proposal document upload failed/);
    assert.equal(events().at(-1), "failed");
  });

  test("stage 7 OrderTotal lookup in Oracle fails -> retried, failure mail; PO Received and Order To ERP not called", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    delete record().salesOrderPayload;
    state.oracle.getSalesOrderTotal = () => oracleError(500, "server error");
    await orderPlaced();
    await flow.settled();
    assert.equal(calls("getSalesOrderTotal").length, 3, "retried (OPPORTUNITY_RETRY_ATTEMPTS=3 in tests)");
    assert.equal(calls("poReceived").length, 0, "PO Received not sent");
    assert.equal(calls("orderToErp").length, 0, "Order To ERP not sent");
    assert.match(state.mails.at(-1).subject, /PO received update failed/);
    assert.equal(state.mails.filter((m) => /failed/.test(m.subject)).length, 1, "one failure mail");
    assert.equal(events().at(-1), "failed");
    assert.equal(state.callbacks.at(-1).body.stage, "poReceived");
  });

  test("stage 7 OrderTotal lookup returns no OrderTotal -> failure mail; PO Received not called", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    delete record().salesOrderPayload;
    state.oracle.getSalesOrderTotal = () => ok({ OrderHeaderId: 300000888000111 });
    await orderPlaced();
    await flow.settled();
    assert.equal(calls("poReceived").length, 0);
    assert.equal(calls("orderToErp").length, 0);
    assert.match(state.mails.at(-1).subject, /PO received update failed/);
  });

  test("stage 7 PO Received rejected by Oracle -> failure mail; Order To ERP not called", async () => {
    await call("POST", "/create", createBody());
    await flow.settled();
    state.oracle.poReceived = () => oracleError(400, { title: "Invalid PO field" });
    await orderPlaced();
    await flow.settled();
    assert.equal(calls("poReceived").length, 3, "retried, then given up");
    assert.equal(calls("orderToErp").length, 0);
    assert.match(state.mails.at(-1).subject, /PO received update failed/);
    assert.equal(events().at(-1), "failed");
  });
});
