import { createHash, createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCheckoutOrder, isValidRazorpaySignature, verifyCheckoutPayment } from "./payments.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Razorpay payment signatures", () => {
  const secret = "test-key-secret";
  const orderId = "order_test_123";
  const paymentId = "pay_test_456";
  const signature = createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");

  it("accepts a matching order and payment signature", () => {
    expect(isValidRazorpaySignature(orderId, paymentId, signature, secret)).toBe(true);
  });

  it("rejects altered payment details or malformed signatures", () => {
    expect(isValidRazorpaySignature(orderId, "pay_test_other", signature, secret)).toBe(false);
    expect(isValidRazorpaySignature(orderId, paymentId, "not-a-signature", secret)).toBe(false);
  });

  it("creates and verifies a test-mode order against Razorpay's captured payment", async () => {
    vi.stubEnv("RAZORPAY_KEY_ID", "rzp_test_example");
    vi.stubEnv("RAZORPAY_KEY_SECRET", secret);
    const checkoutAddress = {
      email: "customer@example.com",
      fullName: "A Customer",
      phone: "9876543210",
      street: "12 Market Road",
      city: "Chennai",
      region: "Tamil Nadu",
      postalCode: "600001",
    };
    const productRows = [{
      sheetRow: 2,
      product: {
        designCode: "LAN109",
        variantCode: "LAN109-1",
        name: "Silk Saree",
        category: "Silk",
        description: "Handwoven silk saree.",
        color: "Ruby",
        price: 2500,
        stock: 2,
        imageUrl: "",
        active: true,
      },
    }];
    const createRequest = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { amount: number; currency: string; receipt: string };
      expect(body).toMatchObject({ amount: 250000, currency: "INR" });
      expect(body.receipt.length).toBeLessThanOrEqual(40);
      return Response.json({ id: orderId, amount: body.amount, currency: body.currency });
    });
    vi.stubGlobal("fetch", createRequest);

    const created = await createCheckoutOrder(
      { address: checkoutAddress, items: [{ variantCode: "LAN109-1", quantity: 1 }] },
      productRows,
      null,
    );
    expect(created.amount).toBe(250000);

    const checkoutHash = createHash("sha256").update(created.checkoutToken).digest("hex");
    const verificationRequest = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith(`/orders/${orderId}`)) {
        return Response.json({ id: orderId, amount: 250000, currency: "INR", notes: { checkout_hash: checkoutHash } });
      }
      return Response.json({
        id: paymentId,
        order_id: orderId,
        amount: 250000,
        currency: "INR",
        status: "captured",
      });
    });
    vi.stubGlobal("fetch", verificationRequest);
    const verified = await verifyCheckoutPayment({
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
      checkoutToken: created.checkoutToken,
    });

    expect(verified).toMatchObject({
      paymentId,
      email: "customer@example.com",
      amountPaise: 250000,
      items: [{ variantCode: "LAN109-1", quantity: 1, unitPrice: 2500 }],
    });
    expect(verificationRequest).toHaveBeenCalledTimes(2);
  });
});
