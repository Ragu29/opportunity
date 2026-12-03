const axios = require("axios");
const logger = require("../config/logger");
const { httpsAgent } = require("./tls");
const P = require("./payloadBuilder");
const store = require("./store");
const { httpError, clean, now } = require("./util");

// documents attached to the opportunity. The product sends each with /order-placed, either
//   <bodyField>.base64 - the PDF itself (stored in opportunity_documents until it is attached), or
//   <bodyField>.url    - a URL this service downloads it from (only hosts listed in ALLOWED_DOCUMENT_HOSTS)
// One opportunity_documents record per request holds the Base64 of every kind (a field per kind).
const KINDS = {
  // stage 5: proposal document, Title "Others"
  proposal: {
    bodyField: "proposalDocument",
    label: "proposal document",
    base64Field: "proposalBase64",
    sizeField: "proposalSize",
    sourceField: "proposalAttachmentSource",
    urlField: "proposalAttachmentUrl",
  },
  // stage 6: signed order (PO document)
  signed: {
    bodyField: "attachment",
    label: "signed document",
    base64Field: "contentBase64",
    sizeField: "size",
    sourceField: "attachmentSource",
    urlField: "attachmentUrl",
  },
};
const kindOf = (name) => {
  const kind = KINDS[name];
  if (!kind) throw new Error(`Unknown document kind: ${name}`);
  return kind;
};

const MAX_DOCUMENT_BYTES = 15 * 1024 * 1024;

const allowedHosts = () =>
  clean(process.env.ALLOWED_DOCUMENT_HOSTS)
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);

const checkUrl = (value, field = "attachment") => {
  let url;
  try {
    url = new URL(clean(value));
  } catch (e) {
    throw httpError(400, `${field}.url is not a valid URL`);
  }
  if (!["https:", "http:"].includes(url.protocol)) throw httpError(400, `${field}.url must be http(s)`);
  if (!allowedHosts().includes(url.hostname.toLowerCase())) {
    throw httpError(400, `${field}.url host ${url.hostname} is not in ALLOWED_DOCUMENT_HOSTS`);
  }
  return url.toString();
};

// validates a document of an /order-placed body -> { buffer } | { url } | null (nothing sent)
const parseAttachment = (attachment, field = "attachment") => {
  if (!attachment) return null;
  if (clean(attachment.base64)) {
    const buffer = Buffer.from(clean(attachment.base64), "base64");
    if (!P.isPdf(buffer)) throw httpError(400, `${field}.base64 is not a PDF`);
    if (buffer.length > MAX_DOCUMENT_BYTES) throw httpError(413, `${field} is larger than ${MAX_DOCUMENT_BYTES} bytes`);
    return { buffer };
  }
  if (clean(attachment.url)) return { url: checkUrl(attachment.url, field) };
  throw httpError(400, `${field} needs base64 or url`);
};

// saves a document source for a request (Base64 in opportunity_documents, or the URL on the record)
const saveAttachmentSource = async (collection, key, parsed, kindName = "signed") => {
  if (!parsed) return;
  const kind = kindOf(kindName);
  if (parsed.buffer) {
    const documents = await store.getDocuments();
    await documents.updateOne(
      key,
      {
        $set: { ...key, [kind.base64Field]: parsed.buffer.toString("base64"), [kind.sizeField]: parsed.buffer.length, updatedDate: now() },
        $setOnInsert: { createdDate: now() },
      },
      { upsert: true }
    );
    await collection.updateOne(key, { $set: { [kind.sourceField]: "stored", updatedDate: now() }, $unset: { [kind.urlField]: "" } });
  } else {
    await collection.updateOne(key, { $set: { [kind.sourceField]: "url", [kind.urlField]: parsed.url, updatedDate: now() } });
  }
};

// document (PDF Buffer) of one kind for its upload stage
const getDocument = async (doc, tag, kindName) => {
  const kind = kindOf(kindName);
  const log = `upload_${kindName}_document -- ${tag}`;
  const key = { productCode: doc.productCode, reqId: doc.reqId };
  const documents = await store.getDocuments();
  const stored = await documents.findOne(key);
  if (stored && stored[kind.base64Field]) {
    const buffer = Buffer.from(stored[kind.base64Field], "base64");
    if (P.isPdf(buffer)) {
      logger.info(`${log} -- ${kind.label} read from opportunity_documents (${buffer.length} bytes)`);
      return buffer;
    }
    logger.error(`${log} -- stored ${kind.label} is not a PDF (${buffer.length} bytes)`);
  }
  if (!clean(doc[kind.urlField])) {
    throw httpError(400, `No ${kind.label} for ${tag}: send ${kind.bodyField} (base64 or url) with /opportunity/order-placed`);
  }
  const url = checkUrl(doc[kind.urlField], kind.bodyField);
  logger.info(`${log} -- GET ${url}`);
  let response;
  try {
    response = await axios.request({
      method: "get",
      url,
      responseType: "arraybuffer",
      maxContentLength: MAX_DOCUMENT_BYTES,
      // certificate verified; TLS_CA_FILE supplies the intermediate when the host does not send it (services/tls.js)
      httpsAgent: httpsAgent(),
      timeout: 30000,
    });
  } catch (e) {
    const reason = (e.response && e.response.status) || e.code || e.message;
    logger.error(`${log} -- ${kind.label} download failed: ${reason}`);
    throw httpError(502, `${kind.label} download failed: ${reason}`);
  }
  const document = Buffer.from(response.data || []);
  if (!P.isPdf(document)) {
    logger.error(`${log} -- download is not a PDF (${document.length} bytes)`);
    throw httpError(404, `${kind.label} not available for ${tag}${kindName === "signed" ? " (document not signed yet?)" : ""}`);
  }
  logger.info(`${log} -- ${kind.label} downloaded (${document.length} bytes)`);
  return document;
};

const getSignedDocument = (doc, tag) => getDocument(doc, tag, "signed");

// the Base64 copy is not needed once the document is attached in Oracle; the record goes when no document is left
const removeStoredDocument = async (doc, kindName = "signed") => {
  const kind = kindOf(kindName);
  const key = { productCode: doc.productCode, reqId: doc.reqId };
  const documents = await store.getDocuments();
  await documents.updateOne(key, { $unset: { [kind.base64Field]: "", [kind.sizeField]: "" } });
  const empty = Object.fromEntries(Object.values(KINDS).map((k) => [k.base64Field, { $exists: false }]));
  await documents.deleteOne({ ...key, ...empty });
};

module.exports = { KINDS, parseAttachment, saveAttachmentSource, getDocument, getSignedDocument, removeStoredDocument, MAX_DOCUMENT_BYTES };
