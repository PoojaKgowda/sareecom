import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Address, CheckoutItem, OrderItem, Product } from "./types.js";
import { addressSchema } from "./schemas.js";

const verificationSchema = z.object({
  razorpay_order_id: z.string().min(1).max(100),
  razorpay_payment_id: z.string().min(1).max(100),
  razorpay_signature: z.string().regex(/^[a-f\d]{64}$/i),
  checkoutToken: z.string().min(1).max(20_000),
});

interface CheckoutSnapshot {
  expiresAt: number;
  email: string;
  accountEmail: string | null;
  address: Address;
  items: OrderItem[];
  amountPaise: number;
}

interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  notes?: Record<string, string>;
}

interface RazorpayPayment {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
}

function razorpayCredentials(): { keyId: string; keySecret: string } {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) {
    throw Object.assign(new Error("Razorpay test credentials are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET."), { status: 503 });
  }
  if (!keyId.startsWith("rzp_test_")) {
    throw Object.assign(new Error("Checkout is configured for test mode only. Use a Razorpay test key ID beginning with rzp_test_."), { status: 503 });
  }
  return { keyId, keySecret };
}

async function razorpayRequest<T>(path: string, method: "GET" | "POST", payload?: Record<string, unknown>): Promise<T> {
  const { keyId, keySecret } = razorpayCredentials();
  let response: Response;
  try {
    response = await fetch(`https://api.razorpay.com/v1${path}`, {
      method,
      headers: {
        Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
        ...(payload ? { "Content-Type": "application/json" } : {}),
      },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw Object.assign(new Error(`Could not connect to Razorpay: ${error instanceof Error ? error.message : "network error"}`), { status: 502 });
  }

  const body = await response.text();
  let result: unknown;
  try {
    result = JSON.parse(body);
  } catch {
    throw Object.assign(new Error(`Razorpay returned an unexpected response (HTTP ${response.status}).`), { status: 502 });
  }
  if (!response.ok) {
    const description = result && typeof result === "object" && "error" in result
      && result.error && typeof result.error === "object" && "description" in result.error
      && typeof result.error.description === "string"
      ? result.error.description
      : `HTTP ${response.status}`;
    throw Object.assign(new Error(`Razorpay request failed: ${description}`), { status: 502 });
  }
  return result as T;
}

function encodeCheckoutToken(snapshot: CheckoutSnapshot, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(snapshot)).toString("base64url");
  const signature = createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

function decodeCheckoutToken(token: string, secret: string): CheckoutSnapshot {
  const [encoded, suppliedSignature, extra] = token.split(".");
  if (!encoded || !suppliedSignature || extra !== undefined) {
    throw Object.assign(new Error("The checkout session is invalid. Please try again."), { status: 400 });
  }
  const expectedSignature = createHmac("sha256", secret).update(encoded).digest();
  let actualSignature: Buffer;
  try {
    actualSignature = Buffer.from(suppliedSignature, "base64url");
  } catch {
    throw Object.assign(new Error("The checkout session is invalid. Please try again."), { status: 400 });
  }
  if (actualSignature.length !== expectedSignature.length || !timingSafeEqual(actualSignature, expectedSignature)) {
    throw Object.assign(new Error("The checkout session is invalid. Please try again."), { status: 400 });
  }

  try {
    const snapshot = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as CheckoutSnapshot;
    if (!Number.isInteger(snapshot.expiresAt) || snapshot.expiresAt < Date.now()) {
      throw new Error("expired");
    }
    return {
      ...snapshot,
      address: addressSchema.parse(snapshot.address),
    };
  } catch {
    throw Object.assign(new Error("The checkout session has expired or is invalid. Please start checkout again."), { status: 400 });
  }
}

export function isValidRazorpaySignature(orderId: string, paymentId: string, signature: string, secret: string): boolean {
  const expected = createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(signature, "hex");
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function createCheckoutOrder(
  checkout: { address: Address; items: CheckoutItem[] },
  productRows: Array<{ product: Product; sheetRow: number }>,
  accountEmail: string | null,
): Promise<{ keyId: string; orderId: string; amount: number; currency: string; checkoutToken: string }> {
  const { keyId, keySecret } = razorpayCredentials();
  const items: OrderItem[] = checkout.items.map(({ variantCode, quantity }) => {
    const product = productRows.find((row) => row.product.variantCode === variantCode && row.product.active)?.product;
    if (!product) throw Object.assign(new Error(`Saree ${variantCode} is no longer available.`), { status: 409 });
    if (product.stock < quantity) {
      throw Object.assign(new Error(product.stock ? `Only ${product.stock} of ${product.name} (${product.color}) remain.` : `${product.name} (${product.color}) is out of stock.`), { status: 409 });
    }
    return {
      variantCode,
      name: product.name,
      color: product.color,
      quantity,
      unitPrice: product.price,
    };
  });
  const amountPaise = items.reduce((sum, item) => sum + Math.round(item.unitPrice * 100) * item.quantity, 0);
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
    throw Object.assign(new Error("The order total is invalid."), { status: 400 });
  }

  const snapshot: CheckoutSnapshot = {
    expiresAt: Date.now() + 30 * 60 * 1000,
    email: checkout.address.email,
    accountEmail,
    address: checkout.address,
    items,
    amountPaise,
  };
  const checkoutToken = encodeCheckoutToken(snapshot, keySecret);
  const checkoutHash = createHash("sha256").update(checkoutToken).digest("hex");
  const razorpayOrder = await razorpayRequest<RazorpayOrder>("/orders", "POST", {
    amount: amountPaise,
    currency: "INR",
    receipt: `co-${randomUUID().replaceAll("-", "")}`,
    expire_by: Math.floor(snapshot.expiresAt / 1000),
    notes: { checkout_hash: checkoutHash },
  });
  if (!razorpayOrder.id || razorpayOrder.amount !== amountPaise || razorpayOrder.currency !== "INR") {
    throw Object.assign(new Error("Razorpay created an order with unexpected payment details."), { status: 502 });
  }
  return { keyId, orderId: razorpayOrder.id, amount: amountPaise, currency: "INR", checkoutToken };
}

export async function verifyCheckoutPayment(input: unknown): Promise<{
  paymentId: string;
  email: string;
  accountEmail: string | null;
  address: Address;
  items: OrderItem[];
  amountPaise: number;
}> {
  const parsed = verificationSchema.parse(input);
  const { keySecret } = razorpayCredentials();
  if (!isValidRazorpaySignature(parsed.razorpay_order_id, parsed.razorpay_payment_id, parsed.razorpay_signature, keySecret)) {
    throw Object.assign(new Error("Payment verification failed. Please contact the store before trying again."), { status: 400 });
  }

  const snapshot = decodeCheckoutToken(parsed.checkoutToken, keySecret);
  const [razorpayOrder, payment] = await Promise.all([
    razorpayRequest<RazorpayOrder>(`/orders/${encodeURIComponent(parsed.razorpay_order_id)}`, "GET"),
    razorpayRequest<RazorpayPayment>(`/payments/${encodeURIComponent(parsed.razorpay_payment_id)}`, "GET"),
  ]);
  const expectedCheckoutHash = createHash("sha256").update(parsed.checkoutToken).digest("hex");
  if (
    razorpayOrder.id !== parsed.razorpay_order_id
    || razorpayOrder.amount !== snapshot.amountPaise
    || razorpayOrder.currency !== "INR"
    || razorpayOrder.notes?.checkout_hash !== expectedCheckoutHash
    || payment.id !== parsed.razorpay_payment_id
    || payment.order_id !== parsed.razorpay_order_id
    || payment.amount !== snapshot.amountPaise
    || payment.currency !== "INR"
  ) {
    throw Object.assign(new Error("The payment details do not match this checkout."), { status: 400 });
  }

  let verifiedPayment = payment;
  if (payment.status === "authorized") {
    verifiedPayment = await razorpayRequest<RazorpayPayment>(`/payments/${encodeURIComponent(payment.id)}/capture`, "POST", {
      amount: snapshot.amountPaise,
      currency: "INR",
    });
  }
  if (verifiedPayment.status !== "captured") {
    throw Object.assign(new Error("Razorpay has not captured this payment yet. Please contact the store if your account was charged."), { status: 409 });
  }

  return {
    paymentId: parsed.razorpay_payment_id,
    email: snapshot.email,
    accountEmail: snapshot.accountEmail,
    address: snapshot.address,
    items: snapshot.items,
    amountPaise: snapshot.amountPaise,
  };
}
