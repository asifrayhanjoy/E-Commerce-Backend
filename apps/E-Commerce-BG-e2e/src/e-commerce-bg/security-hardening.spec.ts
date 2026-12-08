import axios from "axios";
import { randomUUID } from "node:crypto";

// Authenticated integration cases are enabled by the E2E_* variables they reference below.
const baseUrl = process.env.E2E_API_URL || "http://127.0.0.1:8080";
const client = axios.create({ baseURL: baseUrl, validateStatus: () => true });
const userAccessToken = process.env.E2E_USER_ACCESS_TOKEN;

describe("Security and checkout hardening integration", () => {
  it("rejects unauthenticated protected routes", async () => {
    const response = await client.get("/api/v1/auth/addresses");
    expect(response.status).toBe(401);
  });

  it("rejects customer RBAC role on seller-only routes", async () => {
    const response = await client.get("/api/v1/auth/seller-settings", {
      headers: { "x-auth-role": "user" },
    });
    expect([401, 403]).toContain(response.status);
  });

  it("requires an Idempotency-Key for checkout mutations", async () => {
    const response = await client.post("/api/payments/prepare-checkout", {});
    expect([400, 401]).toContain(response.status);
  });

  it("returns a request id on gateway responses", async () => {
    const response = await client.get("/health");
    expect(response.headers["x-request-id"]).toBeTruthy();
  });

  it("requires authentication for review mutations", async () => {
    const response = await client.post("/api/v1/products/507f1f77bcf86cd799439011/reviews", {
      rating: 5,
      comment: "integration review",
    });
    expect([401, 403]).toContain(response.status);
  });

  const adminRbacTest = userAccessToken ? it : it.skip;
  adminRbacTest("denies non-admin access to the reliability summary", async () => {
    const response = await client.get("/api/v1/admin/reliability", {
      headers: {
        Authorization: `Bearer ${userAccessToken}`,
        "x-auth-role": "user",
      },
    });

    expect(response.status).toBe(403);
  });

  const refreshToken = process.env.E2E_REFRESH_TOKEN;
  const refreshTest = refreshToken ? it : it.skip;
  refreshTest("rotates refresh tokens and revokes a reused token family", async () => {
    const oldCookie = `refresh_token=${refreshToken}`;
    const rotate = await client.post(
      "/api/v1/auth/refresh-token",
      { role: "user" },
      { headers: { Cookie: oldCookie, "x-auth-role": "user" } }
    );

    expect(rotate.status).toBe(201);
    const setCookies = rotate.headers["set-cookie"] || [];
    const rotatedCookie = Array.isArray(setCookies)
      ? setCookies.find((cookie: string) => cookie.startsWith("refresh_token="))
      : undefined;
    expect(rotatedCookie).toBeTruthy();

    const reuse = await client.post(
      "/api/v1/auth/refresh-token",
      { role: "user" },
      { headers: { Cookie: oldCookie, "x-auth-role": "user" } }
    );
    expect(reuse.status).toBe(401);

    const familyReuse = await client.post(
      "/api/v1/auth/refresh-token",
      { role: "user" },
      { headers: { Cookie: rotatedCookie!.split(";")[0], "x-auth-role": "user" } }
    );
    expect(familyReuse.status).toBe(401);
  });

  const checkoutPayload = process.env.E2E_CHECKOUT_PREPARE_PAYLOAD;
  const checkoutTest =
    userAccessToken && checkoutPayload ? it : it.skip;
  checkoutTest(
    "keeps checkout preparation idempotent and preserves the demo payment lock",
    async () => {
      const payload = JSON.parse(checkoutPayload as string);
      const headers = {
        Authorization: `Bearer ${userAccessToken}`,
        "x-auth-role": "user",
        "Idempotency-Key": `checkout-${randomUUID()}`,
      };
      const first = await client.post(
        "/api/payments/prepare-checkout",
        payload,
        { headers }
      );
      expect(first.status).toBe(201);

      await new Promise((resolve) => setTimeout(resolve, 250));
      const replay = await client.post(
        "/api/payments/prepare-checkout",
        payload,
        { headers }
      );
      expect(replay.status).toBe(first.status);
      expect(replay.data.checkoutSessionId).toBe(first.data.checkoutSessionId);

      const paymentMethod = String(payload.paymentMethod || "STRIPE_CARD");
      const paymentDetails =
        paymentMethod === "BANK_TRANSFER"
          ? {
              bankName: "Demo Bank",
              accountLast4: "4242",
              reference: "DEMO-1234",
            }
          : paymentMethod === "BKASH" || paymentMethod === "NAGAD"
            ? { walletNumber: "01700000000" }
            : { cardLast4: "4242" };
      const execution = await client.post(
        "/api/payments/execute",
        {
          checkoutSessionId: first.data.checkoutSessionId,
          paymentMethod,
          paymentDetails,
        },
        {
          headers: {
            Authorization: `Bearer ${userAccessToken}`,
            "x-auth-role": "user",
            "Idempotency-Key": `execute-${randomUUID()}`,
          },
        }
      );

      expect(execution.status).toBe(403);
      expect(execution.data.code).toBe("DEMO_MODE_FINAL_CHARGE_LOCKED");
    }
  );

  const reviewId = process.env.E2E_REVIEW_ID;
  const nonOwnerReviewToken = process.env.E2E_REVIEW_NON_OWNER_TOKEN;
  const reviewOwnershipTest =
    reviewId && nonOwnerReviewToken ? it : it.skip;
  reviewOwnershipTest(
    "rejects review edits and deletes from a non-owner",
    async () => {
      const headers = {
        Authorization: `Bearer ${nonOwnerReviewToken}`,
        "x-auth-role": "user",
      };
      const update = await client.patch(
        `/api/v1/products/reviews/${reviewId}`,
        { comment: "Not the review owner", rating: 1 },
        { headers }
      );
      const remove = await client.delete(
        `/api/v1/products/reviews/${reviewId}`,
        { headers }
      );

      expect(update.status).toBe(403);
      expect(remove.status).toBe(403);
    }
  );
});
