const Transport = require("winston-transport");

// Every log line of one opportunity process (tag "PRODUCT/reqId": API calls, each Oracle request + response with its
// payload, retries, locks, mails, callbacks, errors) is also kept in MongoDB opportunity_logs, so the whole process of
// one request can be read with GET /opportunity/logs/:productCode/:reqId. The log file keeps everything as before.
// Lines are kept OPPORTUNITY_LOG_RETENTION_DAYS (default 365) days. OPPORTUNITY_DB_LOGS=false turns it off.
// db / product config are required lazily: config/logger.js loads this file, and db.js itself logs.

const MAX_MESSAGE = 20000;
let seq = 0;
let indexed = false;

const retentionDays = () => Math.max(1, parseInt(process.env.OPPORTUNITY_LOG_RETENTION_DAYS, 10) || 365);

const getLogs = async () => {
  const { getCollections } = require("./db");
  const { logs } = await getCollections();
  if (logs && !indexed) {
    indexed = true;
    try {
      await logs.createIndex({ productCode: 1, reqId: 1, at: 1, seq: 1 });
      await logs.createIndex({ at: 1 }, { expireAfterSeconds: retentionDays() * 24 * 60 * 60 });
    } catch (err) {
      indexed = false;
    }
  }
  return logs;
};

// "CCD/20000" -> { productCode, reqId } when it names a configured product, else null (health checks, docs, ...)
const parseTag = (tag) => {
  const match = /^([A-Za-z0-9]+)\/([A-Za-z0-9_-]{1,64})$/.exec(String(tag || ""));
  if (!match) return null;
  const productCode = match[1].toUpperCase();
  const { listProducts } = require("../config/products");
  if (!listProducts().some((p) => p.productCode === productCode)) return null;
  return { productCode, reqId: match[2] };
};

// stores one log line; never throws (logging must not break the flow)
const record = async (info) => {
  if (process.env.OPPORTUNITY_DB_LOGS === "false") return;
  const key = parseTag(info && info.reqId);
  if (!key) return;
  try {
    const logs = await getLogs();
    if (!logs) return;
    const message = String(info.stack || info.message || "");
    await logs.insertOne({
      ...key,
      at: new Date(),
      seq: ++seq,
      level: String(info.level || "info"),
      message: message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}... (truncated)` : message,
    });
  } catch (err) {
    // the line is still in the log file
  }
};

// every stored line of one request, oldest first
const list = async (productCode, reqId, { limit = 5000 } = {}) => {
  const logs = await getLogs();
  if (!logs) return [];
  const lines = await logs.find({ productCode, reqId }).toArray();
  return lines
    .sort((a, b) => new Date(a.at) - new Date(b.at) || a.seq - b.seq)
    .slice(-limit)
    .map(({ at, level, message }) => ({ at, level, message }));
};

class RequestLogTransport extends Transport {
  log(info, callback) {
    record(info);
    callback();
  }
}

module.exports = { RequestLogTransport, record, list, parseTag };
