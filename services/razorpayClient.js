// Single Razorpay client for the app (controllers used to construct their own
// instances inline). When RAZORPAY_MOCK=1 (tests only — never set in any
// deployment) an in-memory fake with the same surface is used so the payment
// state machine can be exercised without network access or real money.
const Razorpay = require("razorpay");

function realClient() {
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
}

function mockClient() {
  const orders = new Map();
  const payments = new Map();
  const refunds = new Map();
  let seq = 0;
  const fail = { ordersCreate: false, paymentsRefund: false, paymentsFetch: false, refundsFetch: false };
  const calls = { ordersCreate: 0, paymentsFetch: 0, paymentsRefund: 0, refundsFetch: 0 };
  // refundStatus: what a new refund reports ("processed" = instant, "pending" = bank still processing)
  // maxAmountPaise: Razorpay's per-payment cap (₹5,00,000 by default on an account); null = no cap
  // speedProcessed: the speed a new refund reports having been processed at ("normal" like Razorpay's test mode
  // does even for `optimum`; "instant" = the live UPI / netbanking case)
  const mock = { orders, payments, refunds, fail, calls, refundStatus: "processed", speedProcessed: "normal", maxAmountPaise: null };
  return {
    key_id: process.env.RAZORPAY_KEY_ID || "rzp_test_mock",
    key_secret: process.env.RAZORPAY_KEY_SECRET || "mock_secret",
    __mock: mock,
    orders: {
      async create({ amount, currency, receipt }) {
        calls.ordersCreate += 1;
        if (fail.ordersCreate) throw new Error("mock: razorpay orders.create failed");
        if (!Number.isInteger(amount)) throw new Error("mock: amount must be integer paise");
        if (mock.maxAmountPaise && amount > mock.maxAmountPaise) {
          // the SDK's rejection, as Razorpay sends it
          const description = "Amount exceeds maximum amount allowed.";
          throw Object.assign(new Error(description), { statusCode: 400, error: { code: "BAD_REQUEST_ERROR", description } });
        }
        const id = `order_mock${String(++seq).padStart(6, "0")}`;
        const order = { id, entity: "order", amount, amount_paid: 0, currency, receipt, status: "created" };
        orders.set(id, order);
        return order;
      },
      async fetch(id) {
        const o = orders.get(id);
        if (!o) throw Object.assign(new Error("mock: order not found"), { statusCode: 400 });
        return o;
      },
    },
    payments: {
      async fetch(id) {
        calls.paymentsFetch += 1;
        if (fail.paymentsFetch) throw new Error("mock: razorpay payments.fetch failed");
        const p = payments.get(id);
        if (!p) throw Object.assign(new Error("mock: payment not found"), { statusCode: 400 });
        return p;
      },
      async refund(paymentId, { amount, speed }) {
        calls.paymentsRefund += 1;
        if (fail.paymentsRefund) throw new Error("mock: razorpay payments.refund failed");
        const p = payments.get(paymentId);
        if (!p) throw Object.assign(new Error("mock: payment not found"), { statusCode: 400 });
        // like Razorpay: a refund the bank failed gives the money back, so it does not count
        const already = [...refunds.values()].filter((r) => r.payment_id === paymentId && r.status !== "failed").reduce((a, r) => a + r.amount, 0);
        if (already + amount > p.amount) throw Object.assign(new Error("mock: refund exceeds payment"), { statusCode: 400 });
        const id = `rfnd_mock${String(++seq).padStart(6, "0")}`;
        const refund = { id, entity: "refund", payment_id: paymentId, amount, status: mock.refundStatus, speed_requested: speed, speed_processed: mock.speedProcessed, created_at: Math.floor(Date.now() / 1000) };
        refunds.set(id, refund);
        return { ...refund };
      },
      // GET /payments/:id/refunds — the live Majestic key is refused here (403,
      // seen 2026-11-30), so the mock refuses it too: code must not depend on it
      async fetchMultipleRefund() {
        throw Object.assign(new Error("Access is forbidden"), { statusCode: 403, error: { code: "BAD_REQUEST_ERROR", description: "Access is forbidden" } });
      },
      async fetchRefund(paymentId, refundId) {
        calls.refundsFetch += 1;
        if (fail.refundsFetch) throw new Error("mock: razorpay refund fetch failed");
        const r = refunds.get(refundId);
        if (!r || r.payment_id !== paymentId) throw Object.assign(new Error("mock: refund not found"), { statusCode: 400 });
        return { ...r };
      },
    },
    // the SDK's raw request layer: GET /refunds?payment_id= (allowed for the live key)
    api: {
      async get({ url, data = {} }) {
        if (url !== "/refunds") throw Object.assign(new Error(`mock: GET ${url} not mocked`), { statusCode: 400 });
        calls.refundsFetch += 1;
        if (fail.refundsFetch) throw new Error("mock: razorpay refunds fetch failed");
        const items = [...refunds.values()].filter((r) => !data.payment_id || r.payment_id === data.payment_id).map((r) => ({ ...r }));
        return { entity: "collection", count: items.length, items };
      },
    },
    // Test helper: register a payment as Razorpay would report it.
    __registerPayment({ id, order_id, amount, currency = "INR", status = "captured", method = "upi" }) {
      const p = { id, entity: "payment", order_id, amount, currency, status, method };
      payments.set(id, p);
      return p;
    },
  };
}

let client = null;
function getRazorpay() {
  if (!client) client = process.env.RAZORPAY_MOCK === "1" ? mockClient() : realClient();
  return client;
}

module.exports = { getRazorpay };
