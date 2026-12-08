import { NextFunction, Request, Response } from "express";
import Stripe from "stripe";
import { PrismaClient } from "@prisma/client";
import crypto from "crypto";
import type { AuthoritativeTotals, PaymentMethod } from "../types/payment.types";
import {
  isDemoPaymentLockEnabled,
  isDemoCredentialValue,
  isPrismaDataConversionError,
  paymentRedis,
  writePaymentAudit,
} from "../utils/paymentSecurity";
import { recordDomainEvent } from "../../../E-Commerce-BG/src/utils/domainEvents";

const prisma = new PrismaClient();
const redis = paymentRedis;

const money = (value: number) => Number(value.toFixed(2));
const PLATFORM_FEE_PERCENTAGE = 10;
const CHECKOUT_SESSION_TTL_SECONDS = 10 * 60;
const siteConfigSelect = {
  id: true,
  stripeEnabled: true,
  bkashEnabled: true,
  nagadEnabled: true,
  bankTransferEnabled: true,
  paymentDemoLock: true,
  usdToBdtRate: true,
  platformCommissionPercentage: true,
  apiMode: true,
  officialBkashNumber: true,
  officialNagadNumber: true,
  companyBankDetails: true,
} as const;
const PAYMENT_METHODS = [
  "STRIPE_CARD",
  "BANK_TRANSFER",
  "BKASH",
  "NAGAD",
] as const;
type CheckoutPaymentMethod = (typeof PAYMENT_METHODS)[number];

class PaymentValidationError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

const readSiteConfig = async () => {
  try {
    return await prisma.site_config.findFirst({ select: siteConfigSelect });
  } catch (error) {
    if (!isPrismaDataConversionError(error)) throw error;
    console.warn(
      "Unable to decode legacy site_config data; using safe payment defaults."
    );
    return null;
  }
};

const getSiteConfig = async () => {
  const config = await readSiteConfig();
  const environmentBankDetails = {
    bankName: process.env.BANK_TRANSFER_BANK_NAME || "",
    accountHolderName: process.env.BANK_TRANSFER_ACCOUNT_NAME || "",
    accountNumber: process.env.BANK_TRANSFER_ACCOUNT_NUMBER || "",
    routingNumber: process.env.BANK_TRANSFER_ROUTING_NUMBER || "",
    branch: process.env.BANK_TRANSFER_BRANCH || "",
  };
  const hasEnvironmentBankDetails = Object.values(environmentBankDetails).some(
    (value) => value.trim().length > 0
  );
  return {
    stripeEnabled: config?.stripeEnabled !== false,
    bkashEnabled: config?.bkashEnabled !== false,
    nagadEnabled: config?.nagadEnabled !== false,
    bankTransferEnabled: config?.bankTransferEnabled !== false,
    paymentDemoLock: config?.paymentDemoLock !== false,
    usdToBdtRate: Number(config?.usdToBdtRate ?? 110),
    platformCommissionPercentage: PLATFORM_FEE_PERCENTAGE,
    apiMode: config?.apiMode || "Sandbox",
    officialBkashNumber: config?.officialBkashNumber || "",
    officialNagadNumber: config?.officialNagadNumber || "",
    companyBankDetails:
      config?.companyBankDetails ||
      (hasEnvironmentBankDetails ? environmentBankDetails : null),
  };
};

export const getPaymentMethods = async (_req: Request, res: Response) => {
  const config = await getSiteConfig();
  const methods = [
    { id: "STRIPE_CARD", name: "Credit / Debit Card", enabled: config.stripeEnabled, currency: "USD" },
    { id: "BKASH", name: "bKash", enabled: config.bkashEnabled, currency: "BDT", merchantNumber: config.officialBkashNumber },
    { id: "NAGAD", name: "Nagad", enabled: config.nagadEnabled, currency: "BDT", merchantNumber: config.officialNagadNumber },
    { id: "BANK_TRANSFER", name: "Bank Transfer", enabled: config.bankTransferEnabled, currency: "BDT", bankDetails: config.companyBankDetails },
  ].filter((method) => method.enabled);

  res.json({
    methods,
    currency: { usdToBdtRate: config.usdToBdtRate, apiMode: config.apiMode },
    demoLocked: isDemoPaymentLockEnabled(config.paymentDemoLock),
  });
};

export const calculateAuthoritativeTotals = async (
  cart: unknown,
  couponCode?: string
): Promise<AuthoritativeTotals & { resolvedCart: any[] }> => {
  if (!Array.isArray(cart) || cart.length === 0 || cart.length > 50) {
    throw new PaymentValidationError("Cart is empty or invalid.");
  }

  if (
    cart.some(
      (item: any) =>
        !item ||
        typeof item !== "object" ||
        typeof item.id !== "string" ||
        !/^[a-f\d]{24}$/i.test(item.id)
    )
  ) {
    throw new PaymentValidationError("Every cart item must include a product ID.");
  }
  const ids = [...new Set(cart.map((item: any) => item.id))];

  const products = await prisma.products.findMany({
    where: { id: { in: ids }, isDeleted: false, status: "Active" },
    include: { Shop: { select: { sellerId: true } } },
  });
  const productById = new Map(products.map((product) => [product.id, product]));
  let subtotalAmount = 0;
  const resolvedCart: any[] = [];
  const quantityByProduct = new Map<string, number>();

  for (const item of cart) {
    const product = productById.get(item.id);
    const quantity = item.quantity;
    if (!product) throw new PaymentValidationError(`Product ${item.id} is unavailable.`);
    if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      throw new PaymentValidationError("Quantity is invalid.");
    }
    quantityByProduct.set(
      product.id,
      (quantityByProduct.get(product.id) || 0) + quantity
    );

    const selectedOptions =
      item.selectedOptions &&
      typeof item.selectedOptions === "object" &&
      !Array.isArray(item.selectedOptions)
        ? item.selectedOptions as Record<string, unknown>
        : {};
    const requestedPlanName =
      typeof selectedOptions.pricingPlanName === "string"
        ? selectedOptions.pricingPlanName.trim()
        : "";
    const requestedSize =
      typeof selectedOptions.size === "string"
        ? selectedOptions.size.trim()
        : "";
    const plans = Array.isArray(product.pricingPlans)
      ? product.pricingPlans
      : [];
    const selectedPlan = requestedPlanName
      ? plans.find(
          (plan) =>
            plan &&
            typeof plan === "object" &&
            !Array.isArray(plan) &&
            (plan as Record<string, unknown>).name === requestedPlanName
        )
      : undefined;
    if (requestedPlanName && !selectedPlan) {
      throw new PaymentValidationError(
        `The selected option for ${product.title} is unavailable.`
      );
    }
    if (
      selectedPlan &&
      (selectedPlan as Record<string, unknown>).inStock === false
    ) {
      throw new PaymentValidationError(
        `The selected option for ${product.title} is out of stock.`
      );
    }
    if (
      requestedSize &&
      Array.isArray(product.sizes) &&
      product.sizes.length > 0 &&
      !product.sizes.includes(requestedSize)
    ) {
      throw new PaymentValidationError(
        `The selected size for ${product.title} is unavailable.`
      );
    }

    const salePrice = selectedPlan
      ? Number((selectedPlan as Record<string, unknown>).price)
      : Number(product.sale_price);
    if (!Number.isFinite(salePrice) || salePrice <= 0) {
      throw new PaymentValidationError(`Product ${product.title} has an invalid price.`);
    }
    subtotalAmount += salePrice * quantity;
    resolvedCart.push({
      id: product.id,
      shopId: product.shopId,
      sellerId: product.Shop.sellerId,
      title: product.title,
      quantity,
      sale_price: salePrice,
      selectedOptions: {
        ...(requestedPlanName ? { pricingPlanName: requestedPlanName } : {}),
        ...(requestedSize ? { size: requestedSize } : {}),
      },
    });
  }

  for (const [productId, quantity] of quantityByProduct) {
    const product = productById.get(productId);
    if (!product || product.stock < quantity) {
      throw new PaymentValidationError(
        `Insufficient stock for ${product?.title || "a cart item"}.`
      );
    }
  }

  let discountAmount = 0;
  if (typeof couponCode === "string" && couponCode.trim()) {
    const coupon = await (prisma as any).discount_codes.findFirst({
      where: { discountCode: couponCode.trim() },
    });
    if (!coupon) throw new PaymentValidationError("Coupon code is invalid.");
    const eligibleSubtotal = resolvedCart
      .filter((item) => item.sellerId === coupon.sellerId)
      .reduce((sum, item) => sum + item.sale_price * item.quantity, 0);
    const discountValue = Number(coupon.discountValue);
    if (!Number.isFinite(discountValue) || discountValue <= 0 || eligibleSubtotal <= 0) {
      throw new PaymentValidationError("Coupon code is invalid for this cart.");
    }
    if (coupon.discountType === "percentage" && discountValue <= 100) {
      discountAmount = eligibleSubtotal * (discountValue / 100);
    } else if (coupon.discountType === "flat") {
      discountAmount = Math.min(discountValue, eligibleSubtotal);
    } else {
      throw new PaymentValidationError("Coupon type or value is invalid.");
    }
  }

  discountAmount = money(Math.min(Math.max(discountAmount, 0), subtotalAmount));
  const totalAmount = money(subtotalAmount - discountAmount);
  const platformFeeAmount = money(totalAmount * (PLATFORM_FEE_PERCENTAGE / 100));
  const sellerNetAmount = money(totalAmount - platformFeeAmount);

  return {
    subtotalAmount: money(subtotalAmount),
    discountAmount,
    platformFeeAmount,
    sellerNetAmount,
    totalAmount,
    resolvedCart,
  };
};

const normalizeCheckoutPaymentMethod = (
  value: unknown
): CheckoutPaymentMethod => {
  const method = value === "STRIPE" ? "STRIPE_CARD" : value;
  if (
    typeof method !== "string" ||
    !PAYMENT_METHODS.includes(method as CheckoutPaymentMethod)
  ) {
    throw new PaymentValidationError("Select a valid payment method.");
  }
  return method as CheckoutPaymentMethod;
};

const getMethodCurrency = (method: CheckoutPaymentMethod) =>
  method === "STRIPE_CARD" ? "USD" : "BDT";

const convertTotals = (
  totals: AuthoritativeTotals,
  conversionRate: number
): AuthoritativeTotals => ({
  subtotalAmount: money(totals.subtotalAmount * conversionRate),
  discountAmount: money(totals.discountAmount * conversionRate),
  platformFeeAmount: money(totals.platformFeeAmount * conversionRate),
  sellerNetAmount: money(totals.sellerNetAmount * conversionRate),
  totalAmount: money(totals.totalAmount * conversionRate),
});

const ensureMethodEnabled = (
  method: CheckoutPaymentMethod,
  config: Awaited<ReturnType<typeof getSiteConfig>>
) => {
  const enabled =
    method === "STRIPE_CARD"
      ? config.stripeEnabled
      : method === "BKASH"
        ? config.bkashEnabled
        : method === "NAGAD"
          ? config.nagadEnabled
          : config.bankTransferEnabled;

  if (!enabled) {
    throw new PaymentValidationError("This payment method is currently disabled.", 403);
  }
};

const getRequestIp = (req: Request) =>
  req.ip || req.socket.remoteAddress || "";

const assessCheckoutRisk = async (input: {
  userId: string;
  ipAddress: string;
  currency: string;
  orderValue: number;
  checkoutSessionId: string;
  hasCoupon: boolean;
}) => {
  const now = new Date();
  const userVelocitySince = new Date(now.getTime() - 10 * 60 * 1000);
  const ipVelocitySince = new Date(now.getTime() - 15 * 60 * 1000);
  const couponSince = new Date(now.getTime() - 30 * 60 * 1000);
  const historySince = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);
  const [user, recentUserAttempts, recentIpAttempts, recentCouponAttempts, priorOrders] =
    await Promise.all([
      prisma.users.findUnique({
        where: { id: input.userId },
        select: { createdAt: true, emailVerifiedAt: true },
      }),
      (prisma as any).risk_assessments.findMany({
        where: { userId: input.userId, createdAt: { gte: userVelocitySince } },
        select: { id: true },
        take: 10,
      }),
      input.ipAddress
        ? (prisma as any).risk_assessments.findMany({
            where: { ipAddress: input.ipAddress, createdAt: { gte: ipVelocitySince } },
            select: { id: true },
            take: 20,
          })
        : Promise.resolve([]),
      input.hasCoupon
        ? (prisma as any).risk_assessments.findMany({
            where: {
              userId: input.userId,
              createdAt: { gte: couponSince },
              triggeredRules: { has: "coupon_attempt" },
            },
            select: { id: true },
            take: 10,
          })
        : Promise.resolve([]),
      prisma.orders.findMany({
        where: {
          userId: input.userId,
          currency: input.currency,
          createdAt: { gte: historySince },
        },
        select: { totalAmount: true },
        take: 20,
        orderBy: { createdAt: "desc" },
      }),
    ]);

  let score = 0;
  const triggeredRules: string[] = [];
  if (recentUserAttempts.length >= 3) {
    score += 35;
    triggeredRules.push("user_checkout_velocity");
  }
  if (recentIpAttempts.length >= 5) {
    score += 40;
    triggeredRules.push("ip_checkout_velocity");
  }
  if (input.hasCoupon) {
    triggeredRules.push("coupon_attempt");
    if (recentCouponAttempts.length >= 3) {
      score += 25;
      triggeredRules.push("repeated_coupon_attempts");
    }
  }
  const historicalValues = priorOrders
    .map((order) => Number(order.totalAmount))
    .filter((amount) => Number.isFinite(amount) && amount > 0);
  if (historicalValues.length >= 3) {
    const average = historicalValues.reduce((sum, amount) => sum + amount, 0) /
      historicalValues.length;
    if (input.orderValue > Math.max(average * 3, average + 500)) {
      score += 30;
      triggeredRules.push("unusual_order_value_spike");
    }
  }
  if (!user?.emailVerifiedAt) {
    score += 10;
    triggeredRules.push("account_email_unverified");
  }
  if (
    user?.createdAt &&
    now.getTime() - user.createdAt.getTime() < 24 * 60 * 60 * 1000
  ) {
    score += 10;
    triggeredRules.push("new_account");
  }

  score = Math.min(score, 100);
  const riskLevel = score >= 60 ? "HIGH" : score >= 30 ? "MEDIUM" : "LOW";
  const decision = score >= 90 ? "BLOCK" : score >= 60 ? "REVIEW" : "ALLOW";
  await (prisma as any).risk_assessments.create({
    data: {
      userId: input.userId,
      checkoutSessionId: input.checkoutSessionId,
      ipAddress: input.ipAddress || null,
      currency: input.currency,
      orderValue: input.orderValue,
      riskScore: score,
      riskLevel,
      triggeredRules,
      decision,
    },
  });

  return { riskScore: score, riskLevel, decision, triggeredRules };
};

const respondWithPaymentValidationError = async (
  error: unknown,
  req: Request & { user?: { id?: string } },
  res: Response,
  next: NextFunction,
  details: {
    gateway: string;
    action: string;
    checkoutSessionId?: string;
    paymentMethod?: string;
    currency?: string;
    totalAmount?: number;
    maskedPaymentIdentifier?: string;
  }
) => {
  if (!(error instanceof PaymentValidationError)) {
    return next(error);
  }

  await writePaymentAudit({
    userId: req.user?.id,
    checkoutSessionId: details.checkoutSessionId,
    gateway: details.gateway,
    paymentMethod: details.paymentMethod,
    currency: details.currency,
    totalAmount: details.totalAmount,
    maskedPaymentIdentifier: details.maskedPaymentIdentifier,
    action: details.action,
    ipAddress: getRequestIp(req),
    status: "FAILED",
    reason: "checkout_validation_failed",
    endpoint: req.originalUrl,
  });

  return res.status(error.status).json({
    success: false,
    code: "CHECKOUT_VALIDATION_FAILED",
    message: error.message,
  });
};

export const prepareCheckout = async (
  req: Request & { user?: { id?: string } },
  res: Response,
  next: NextFunction
) => {
  let gateway = "UNKNOWN";
  let method: CheckoutPaymentMethod | undefined;

  try {
    method = normalizeCheckoutPaymentMethod(req.body?.paymentMethod);
    gateway = method;
    const config = await getSiteConfig();
    ensureMethodEnabled(method, config);

    if (!req.user?.id) {
      return res.status(401).json({ success: false, message: "Sign in to check out." });
    }

    const couponCode =
      req.body?.couponCode === undefined || req.body?.couponCode === null
        ? undefined
        : typeof req.body.couponCode === "string"
          ? req.body.couponCode
          : (() => {
              throw new PaymentValidationError("Coupon code is invalid.");
            })();
    const authoritative = await calculateAuthoritativeTotals(
      req.body?.cart,
      couponCode
    );
    const currency = getMethodCurrency(method);
    const conversionRate =
      currency === "USD" ? 1 : config.usdToBdtRate;
    if (!Number.isFinite(conversionRate) || conversionRate <= 0) {
      throw new PaymentValidationError("Payment currency conversion is unavailable.", 503);
    }

    const selectedAddressId =
      typeof req.body?.selectedAddressId === "string"
        ? req.body.selectedAddressId
        : null;
    if (!selectedAddressId || !/^[a-f\d]{24}$/i.test(selectedAddressId)) {
      throw new PaymentValidationError("A valid shipping address is required.");
    }
    const address = await prisma.user_addresses.findFirst({
      where: { id: selectedAddressId, userId: req.user.id },
      select: { id: true },
    });
    if (!address) {
      throw new PaymentValidationError("Shipping address is unavailable.");
    }

    const checkoutSessionId = crypto.randomUUID();
    const totals = convertTotals(authoritative, conversionRate);
    let riskAssessment: Awaited<ReturnType<typeof assessCheckoutRisk>> | null = null;
    try {
      riskAssessment = await assessCheckoutRisk({
        userId: req.user.id,
        ipAddress: getRequestIp(req),
        currency,
        orderValue: totals.totalAmount,
        checkoutSessionId,
        hasCoupon: Boolean(couponCode?.trim()),
      });
    } catch (error) {
      console.error("Checkout risk assessment failed; allowing checkout to continue.", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      try {
        await writePaymentAudit({
          userId: req.user.id,
          checkoutSessionId,
          gateway: method,
          paymentMethod: method,
          currency,
          totalAmount: totals.totalAmount,
          ipAddress: getRequestIp(req),
          action: "CHECKOUT_RISK_ASSESSMENT",
          status: "FAILED",
          reason: "risk_assessment_unavailable_checkout_allowed",
          endpoint: req.originalUrl,
        });
      } catch (auditError) {
        console.error("Checkout risk failure audit could not be persisted.", {
          errorName: auditError instanceof Error ? auditError.name : "UnknownError",
        });
      }
    }
    if (riskAssessment?.decision === "BLOCK") {
      await writePaymentAudit({
        userId: req.user.id,
        checkoutSessionId,
        gateway: method,
        paymentMethod: method,
        currency,
        totalAmount: totals.totalAmount,
        ipAddress: getRequestIp(req),
        action: "CHECKOUT_RISK_ASSESSMENT",
        status: "BLOCKED",
        reason: "high_checkout_risk_score",
        endpoint: req.originalUrl,
      });
      return res.status(429).json({
        success: false,
        code: "CHECKOUT_RISK_BLOCKED",
        message: "We could not continue this checkout. Please contact support.",
        riskAssessment: riskAssessment || { status: "UNAVAILABLE" },
      });
    }
    await recordDomainEvent(prisma, {
      eventType: "checkout.attempted",
      aggregateType: "checkout",
      aggregateId: checkoutSessionId,
      payload: {
        checkoutSessionId,
        userId: req.user.id,
        paymentMethod: method,
        currency,
        totalAmount: totals.totalAmount,
      },
    });
    await redis.set(
      `checkout-session:${checkoutSessionId}`,
      {
        userId: req.user.id,
        checkoutSessionId,
        paymentMethod: method,
        currency,
        conversionRate,
        cart: authoritative.resolvedCart,
        totals,
        couponCode: couponCode?.trim() || null,
        shippingAddressId: selectedAddressId,
      },
      { ex: CHECKOUT_SESSION_TTL_SECONDS }
    );

    await writePaymentAudit({
      userId: req.user.id,
      checkoutSessionId,
      gateway: method,
      paymentMethod: method,
      currency,
      totalAmount: totals.totalAmount,
      action: "CHECKOUT_VALIDATION",
      ipAddress: getRequestIp(req),
      status: "PASSED",
      reason: "server_price_coupon_stock_verified",
      endpoint: req.originalUrl,
    });

    return res.status(201).json({
      success: true,
      checkoutSessionId,
      paymentMethod: method,
      currency,
      totals,
      expiresInSeconds: CHECKOUT_SESSION_TTL_SECONDS,
      demoLocked: isDemoPaymentLockEnabled(config.paymentDemoLock),
      checks: {
        serverPriceVerified: true,
        couponVerified: true,
        stockVerified: true,
        sessionIntegrityVerified: true,
      },
      riskAssessment: riskAssessment || { status: "UNAVAILABLE" },
      ...(method === "BKASH"
        ? { merchantNumber: config.officialBkashNumber }
        : {}),
      ...(method === "NAGAD"
        ? { merchantNumber: config.officialNagadNumber }
        : {}),
      ...(method === "BANK_TRANSFER"
        ? { bankDetails: config.companyBankDetails }
        : {}),
    });
  } catch (error) {
    return respondWithPaymentValidationError(
      error,
      req,
      res,
      next,
      {
        gateway,
        action: "CHECKOUT_VALIDATION",
        paymentMethod: method,
      }
    );
  }
};

const getMaskedPaymentIdentifier = (
  method: CheckoutPaymentMethod,
  paymentDetails: Record<string, unknown>
) => {
  const forbiddenSensitiveFields = [
    "cardNumber",
    "pan",
    "number",
    "cardCvc",
    "securityCode",
    "cvc",
    "cvv",
    "pin",
    "otp",
    "expiry",
    "expiration",
    "fullAccountNumber",
    "accountNumber",
    "bankAccountNumber",
  ];
  if (forbiddenSensitiveFields.some((field) => field in paymentDetails)) {
    throw new PaymentValidationError(
      "Do not submit full card, bank, PIN, or OTP credentials."
    );
  }

  if (method === "STRIPE_CARD") {
    const last4 = paymentDetails.cardLast4;
    if (typeof last4 !== "string" || !/^\d{4}$/.test(last4)) {
      throw new PaymentValidationError("Enter valid card details before continuing.");
    }
    return `**** ${last4}`;
  }

  if (method === "BANK_TRANSFER") {
    const bankName = paymentDetails.bankName;
    const last4 = paymentDetails.accountLast4;
    const reference = paymentDetails.reference;
    if (
      typeof bankName !== "string" ||
      bankName.trim().length < 2 ||
      bankName.trim().length > 80 ||
      typeof last4 !== "string" ||
      !/^\d{4}$/.test(last4) ||
      typeof reference !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9-]{3,63}$/.test(reference.trim())
    ) {
      throw new PaymentValidationError("Enter valid bank and reference details.");
    }
    return `**** ${last4}`;
  }

  const walletNumber = paymentDetails.walletNumber;
  if (
    typeof walletNumber !== "string" ||
    !/^01[3-9]\d{8}$/.test(walletNumber)
  ) {
    throw new PaymentValidationError("Enter a valid Bangladesh mobile wallet number.");
  }
  return `${walletNumber.slice(0, 2)}*******${walletNumber.slice(-2)}`;
};

export const addCustomerDemoCard = async (
  req: Request & { user?: { id?: string } },
  res: Response,
  next: NextFunction
) => {
  try {
    if (isDemoPaymentLockEnabled()) {
      await writePaymentAudit({
        userId: req.user?.id,
        gateway: "STRIPE_CARD",
        paymentMethod: "STRIPE_CARD",
        action: "DEMO_CARD_SUBMISSION_BLOCKED",
        ipAddress: getRequestIp(req),
        status: "BLOCKED",
        reason: "demo_mode_prevents_card_submission",
        endpoint: req.originalUrl,
      });
      return res.status(403).json({
        success: false,
        demoLocked: true,
        status: "DEMO_PAYMENT_BLOCKED",
        code: "DEMO_MODE_FINAL_CHARGE_LOCKED",
        gateway: "STRIPE_CARD",
        message:
          "Card submission is locked in Demo Mode. No card was added or charged.",
      });
    }

    return res.status(503).json({
      success: false,
      code: "PAYMENT_GATEWAY_UNAVAILABLE",
      message: "Secure card tokenization is not configured.",
    });
  } catch (error) {
    return respondWithPaymentValidationError(error, req, res, next, {
      gateway: "STRIPE_CARD",
      paymentMethod: "STRIPE_CARD",
      action: "CUSTOMER_DEMO_CARD_ADD_VALIDATION",
    });
  }
};

export const getCustomerDemoCards = async (
  req: Request & { user?: { id?: string } },
  res: Response
) => {
  const cards = await (prisma as any).customer_payment_methods.findMany({
    where: { userId: req.user?.id, demoOnly: true },
    select: {
      id: true,
      brand: true,
      label: true,
      maskedPaymentIdentifier: true,
      demoOnly: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
  });
  return res.json({ cards });
};

export const deleteCustomerDemoCard = async (
  req: Request & { user?: { id?: string } },
  res: Response,
  next: NextFunction
) => {
  try {
    if (!req.user?.id || !/^[a-f\d]{24}$/i.test(req.params.cardId)) {
      return res.status(400).json({ success: false, message: "Card ID is invalid." });
    }
    const card = await (prisma as any).customer_payment_methods.findFirst({
      where: {
        id: req.params.cardId,
        userId: req.user.id,
        demoOnly: true,
      },
      select: { id: true, maskedPaymentIdentifier: true },
    });
    if (!card) {
      return res.status(404).json({ success: false, message: "Saved card not found." });
    }
    await (prisma as any).customer_payment_methods.delete({ where: { id: card.id } });
    await writePaymentAudit({
      userId: req.user.id,
      gateway: "STRIPE_CARD",
      paymentMethod: "STRIPE_CARD",
      action: "CUSTOMER_DEMO_CARD_REMOVED",
      ipAddress: getRequestIp(req),
      status: "PASSED",
      maskedPaymentIdentifier: card.maskedPaymentIdentifier,
      reason: "masked_demo_preview_removed",
      endpoint: req.originalUrl,
    });
    return res.json({ success: true });
  } catch (error) {
    return next(error);
  }
};

export const executePayment = async (
  req: Request & { user?: { id?: string } },
  res: Response,
  next: NextFunction
) => {
  let gateway = "UNKNOWN";
  let method: CheckoutPaymentMethod | undefined;
  let sessionId: string | undefined;
  let currency: string | undefined;
  let totalAmount: number | undefined;
  let maskedPaymentIdentifier: string | undefined;

  try {
    method = normalizeCheckoutPaymentMethod(req.body?.paymentMethod);
    gateway = method;
    sessionId =
      typeof req.body?.checkoutSessionId === "string"
        ? req.body.checkoutSessionId
        : undefined;
    if (!sessionId || !/^[\da-f-]{36}$/i.test(sessionId)) {
      throw new PaymentValidationError("Checkout session is invalid.");
    }

    const session = await redis.get<any>(`checkout-session:${sessionId}`);
    if (!session) {
      throw new PaymentValidationError("Checkout session expired. Please prepare checkout again.", 410);
    }
    if (!req.user?.id || session.userId !== req.user.id) {
      throw new PaymentValidationError("Checkout session does not belong to this account.", 403);
    }
    if (session.paymentMethod !== method) {
      throw new PaymentValidationError("Payment method does not match the prepared checkout.", 409);
    }

    const config = await getSiteConfig();
    ensureMethodEnabled(method, config);
    currency = session.currency;
    totalAmount = Number(session.totals?.totalAmount);
    const paymentDetails =
      req.body?.paymentDetails &&
      typeof req.body.paymentDetails === "object" &&
      !Array.isArray(req.body.paymentDetails)
        ? req.body.paymentDetails as Record<string, unknown>
        : {};
    maskedPaymentIdentifier = getMaskedPaymentIdentifier(method, paymentDetails);

    const currentTotals = await calculateAuthoritativeTotals(
      (session.cart || []).map((item: any) => ({
        id: item.id,
        quantity: item.quantity,
        selectedOptions: item.selectedOptions,
      })),
      session.couponCode || undefined
    );
    const recalculatedTotals = convertTotals(
      currentTotals,
      Number(session.conversionRate)
    );
    if (
      !session.totals ||
      ["subtotalAmount", "discountAmount", "platformFeeAmount", "sellerNetAmount", "totalAmount"].some(
        (key) =>
          Number(session.totals[key]) !==
          Number(recalculatedTotals[key as keyof AuthoritativeTotals])
      )
    ) {
      throw new PaymentValidationError("Prices or stock changed. Prepare checkout again.", 409);
    }

    if (session.shippingAddressId) {
      const address = await prisma.user_addresses.findFirst({
        where: { id: session.shippingAddressId, userId: req.user.id },
        select: { id: true },
      });
      if (!address) {
        throw new PaymentValidationError("Shipping address is no longer available.", 409);
      }
    }

    if (!isDemoPaymentLockEnabled(config.paymentDemoLock)) {
      await writePaymentAudit({
        userId: req.user.id,
        checkoutSessionId: sessionId,
        gateway: method,
        paymentMethod: method,
        currency,
        totalAmount,
        maskedPaymentIdentifier,
        action: "PAYMENT_EXECUTION",
        ipAddress: getRequestIp(req),
        status: "FAILED",
        reason: "live_gateway_execution_not_configured",
        endpoint: req.originalUrl,
      });
      return res.status(503).json({
        success: false,
        code: "PAYMENT_GATEWAY_UNAVAILABLE",
        message: "Live payment execution is not configured.",
      });
    }

    await writePaymentAudit({
      userId: req.user.id,
      checkoutSessionId: sessionId,
      gateway: method,
      paymentMethod: method,
      currency,
      totalAmount,
      maskedPaymentIdentifier,
      action: "DEMO_PAYMENT_LOCKED",
      ipAddress: getRequestIp(req),
      status: "BLOCKED",
      reason: "security_checks_passed_final_charge_locked",
      endpoint: req.originalUrl,
    });

    return res.status(403).json({
      success: false,
      demoLocked: true,
      status: "DEMO_PAYMENT_BLOCKED",
      code: "DEMO_MODE_FINAL_CHARGE_LOCKED",
      gateway: method,
      message:
        "Security and validation checks passed. Live payment execution is locked in Demo Mode; no charge was made.",
      checkoutSessionId: sessionId,
      currency,
      totalAmount,
      maskedPaymentIdentifier,
      checks: {
        serverPriceVerified: true,
        couponVerified: true,
        stockVerified: true,
        sessionIntegrityVerified: true,
      },
    });
  } catch (error) {
    return respondWithPaymentValidationError(
      error,
      req,
      res,
      next,
      {
        gateway,
        checkoutSessionId: sessionId,
        paymentMethod: method,
        currency,
        totalAmount,
        maskedPaymentIdentifier,
        action: "PAYMENT_VALIDATION",
      }
    );
  }
};

const createSession = async (req: any, totals: AuthoritativeTotals & { resolvedCart: any[] }) => {
  const sessionId = crypto.randomUUID();
  const payload = {
    userId: req.user.id,
    cart: totals.resolvedCart,
    totals,
    shippingAddressId: req.body.selectedAddressId || null,
    couponCode: req.body.couponCode || null,
  };
  await redis.set(`payment-session:${sessionId}`, payload, { ex: 600 });
  return sessionId;
};

const blockLegacyPaymentRoute = async (
  req: any,
  res: Response,
  gateway: CheckoutPaymentMethod
) => {
  await writePaymentAudit({
    userId: req.user?.id,
    gateway,
    paymentMethod: gateway,
    action: "LEGACY_PAYMENT_ROUTE_BLOCKED",
    ipAddress: getRequestIp(req),
    status: "BLOCKED",
    reason: "use_prepared_checkout_and_demo_locked_execution",
    endpoint: req.originalUrl,
  });
  return res.status(403).json({
    success: false,
    demoLocked: true,
    status: "DEMO_PAYMENT_BLOCKED",
    code: "DEMO_MODE_FINAL_CHARGE_LOCKED",
    gateway,
    message:
      "Live payment execution is locked in Demo Mode. Use the prepared checkout flow; no charge was made.",
  });
};

const getStripeClient = () => {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secretKey || isDemoCredentialValue(secretKey)) {
    throw new PaymentValidationError("Stripe is not configured with live credentials.", 503);
  }
  return new Stripe(secretKey);
};

export const createStripeSession = async (req: any, res: Response, next: NextFunction) => {
  try {
    const config = await getSiteConfig();
    if (!config.stripeEnabled) throw new PaymentValidationError("Stripe payments are disabled.");
    if (isDemoPaymentLockEnabled(config.paymentDemoLock)) {
      return blockLegacyPaymentRoute(req, res, "STRIPE_CARD");
    }
    const totals = await calculateAuthoritativeTotals(req.body.cart, req.body.couponCode);
    const sessionId = await createSession(req, totals);
    const stripe = getStripeClient();
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      success_url: `${process.env.FRONTEND_URL || "http://localhost:3000"}/payment_success?sessionId=${sessionId}`,
      cancel_url: `${process.env.FRONTEND_URL || "http://localhost:3000"}/checkout?sessionId=${sessionId}`,
      metadata: { sessionId, userId: req.user.id },
      line_items: totals.resolvedCart.map((item) => ({
        quantity: item.quantity,
        price_data: {
          currency: "usd",
          unit_amount: Math.round(item.sale_price * 100),
          product_data: { name: item.title },
        },
      })),
    });

    await redis.set(`stripe-session:${session.id}`, sessionId, { ex: 3600 });
    res.status(201).json({ sessionId, checkoutUrl: session.url, gatewayTransactionId: session.id });
  } catch (error) {
    next(error);
  }
};

export const stripeWebhook = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const signature = req.headers["stripe-signature"];
    if (!signature || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(400).send("Missing Stripe webhook signature");
    const stripe = getStripeClient();
    const event = stripe.webhooks.constructEvent((req as any).rawBody, signature, process.env.STRIPE_WEBHOOK_SECRET);

    if (event.type !== "checkout.session.completed") return res.json({ received: true });
    const existing = await (prisma as any).processed_webhook_events.findUnique({ where: { eventId: event.id } });
    if (existing) return res.json({ received: true });

    const lockKey = `stripe-webhook:${event.id}`;
    const lockAcquired = await redis.set(lockKey, "processing", {
      ex: 180,
      nx: true,
    });
    if (lockAcquired !== "OK") {
      const processed = await (prisma as any).processed_webhook_events.findUnique({
        where: { eventId: event.id },
      });
      return processed
        ? res.json({ received: true })
        : res.status(409).json({ received: false, message: "Webhook is already being processed." });
    }

    let eventRecorded = false;
    try {
      const checkout = event.data.object as Stripe.Checkout.Session;
      const sessionId = checkout.metadata?.sessionId;
      const userId = checkout.metadata?.userId;
      if (!sessionId || !userId) return res.status(400).send("Missing checkout metadata");
      const session = await redis.get<any>(`payment-session:${sessionId}`);
      if (!session || session.userId !== userId) {
        await (prisma as any).processed_webhook_events.create({
          data: { eventId: event.id, gateway: "STRIPE" },
        });
        eventRecorded = true;
        return res.status(200).json({ received: true });
      }

      if (isDemoPaymentLockEnabled((await getSiteConfig()).paymentDemoLock)) {
        await writePaymentAudit({
          userId,
          checkoutSessionId: sessionId,
          gateway: "STRIPE_CARD",
          paymentMethod: "STRIPE_CARD",
          currency: "USD",
          totalAmount: Number(session.totals?.totalAmount),
          action: "STRIPE_WEBHOOK_IGNORED",
          ipAddress: req.ip,
          status: "BLOCKED",
          reason: "demo_mode_prevents_paid_order_creation",
          endpoint: req.originalUrl,
        });
        await (prisma as any).processed_webhook_events.create({
          data: { eventId: event.id, gateway: "STRIPE" },
        });
        eventRecorded = true;
        return res.status(200).json({ received: true, demoLocked: true });
      }

      await createPaidOrders(
        session,
        "STRIPE",
        checkout.id,
        "STRIPE",
        checkout.payment_status === "paid" ? "PAID" : "PENDING"
      );
      await (prisma as any).processed_webhook_events.create({
        data: { eventId: event.id, gateway: "STRIPE" },
      });
      eventRecorded = true;
      return res.json({ received: true });
    } finally {
      if (!eventRecorded) {
        await redis.del(lockKey);
      }
    }
  } catch (error) {
    next(error);
  }
};

const createPaidOrders = async (
  session: any,
  method: "STRIPE" | "BKASH" | "NAGAD" | "BANK_TRANSFER",
  gatewayTransactionId: string,
  currency: "STRIPE" | "BDT",
  paymentStatus: "PAID" | "PENDING" | "UNDER_REVIEW",
  extra: Record<string, unknown> = {}
) => {
  const cart: any[] = session.cart || [];
  const totals = session.totals as AuthoritativeTotals;
  const grouped = new Map<string, any[]>();
  for (const item of cart) {
    const list = grouped.get(item.shopId) || [];
    list.push(item);
    grouped.set(item.shopId, list);
  }

  const created: any[] = [];
  const groupedItems = [...grouped.entries()];
  let remainingDiscount = money(Number(totals.discountAmount || 0));
  const originalSubtotal = Number(totals.subtotalAmount || 0);
  for (const [index, [shopId, items]] of groupedItems.entries()) {
    const existing = await (prisma as any).orders.findFirst({
      where: gatewayTransactionId
        ? { gatewayTransactionId, shopId }
        : { userId: session.userId, shopId },
    });
    if (existing) {
      remainingDiscount = money(
        Math.max(remainingDiscount - Number(existing.discountAmount || 0), 0)
      );
      created.push(existing);
      continue;
    }

    const subtotal = items.reduce((sum, item) => sum + item.sale_price * item.quantity, 0);
    const shopDiscount =
      index === groupedItems.length - 1
        ? remainingDiscount
        : money(
            originalSubtotal > 0
              ? (Number(totals.discountAmount || 0) * subtotal) / originalSubtotal
              : 0
          );
    remainingDiscount = money(Math.max(remainingDiscount - shopDiscount, 0));
    const totalAmount = money(Math.max(subtotal - shopDiscount, 0));
    const commissionRate = await getSiteConfig().then((config) => config.platformCommissionPercentage / 100);
    const platformFeeAmount = money(totalAmount * commissionRate);

    const order = await (prisma as any).orders.create({
      data: {
        userId: session.userId,
        shopId,
        cart: items,
        subtotalAmount: money(subtotal),
        discountAmount: shopDiscount,
        platformFeeAmount,
        sellerNetAmount: money(totalAmount - platformFeeAmount),
        totalAmount,
        coupon: session.couponCode ? { code: session.couponCode } : null,
        paymentMethod: method,
        paymentStatus,
        currency: currency === "STRIPE" ? "USD" : "BDT",
        gatewayTransactionId,
        shippingAddressId: session.shippingAddressId || null,
        ...extra,
      },
    });
    created.push(order);

    if (paymentStatus === "PAID") {
      for (const item of items) {
        const updated = await prisma.products.updateMany({
          where: { id: item.id, stock: { gte: item.quantity } },
          data: { stock: { decrement: item.quantity } },
        });
        if (updated.count !== 1) throw new PaymentValidationError(`Insufficient stock for ${item.title}.`);
      }
    }
  }
  if (created[0]?.id && session.checkoutSessionId) {
    try {
      await (prisma as any).risk_assessments.updateMany({
        where: {
          checkoutSessionId: session.checkoutSessionId,
          userId: session.userId,
        },
        data: { orderId: created[0].id },
      });
    } catch (error) {
      console.error("Order risk assessment could not be linked to the paid order.", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    }
  }
  return created;
};

const normalizeManualFields = (body: any) => ({
  gatewayTransactionId: String(body.trxID || body.transactionId || body.bankReferenceNumber || "").trim(),
  senderAccountNumber: String(body.senderNumber || body.senderAccountNumber || "").trim(),
  senderBankName: String(body.senderBankName || "").trim(),
  paymentProofUrl: typeof body.paymentProofUrl === "string" ? body.paymentProofUrl : null,
  bankReferenceNumber: String(body.bankReferenceNumber || "").trim() || null,
});

export const submitBkashManual = async (req: any, res: Response, next: NextFunction) => {
  try {
    const config = await getSiteConfig();
    if (!config.bkashEnabled) throw new PaymentValidationError("bKash payments are disabled.");
    if (isDemoPaymentLockEnabled(config.paymentDemoLock)) {
      return blockLegacyPaymentRoute(req, res, "BKASH");
    }
    const totals = await calculateAuthoritativeTotals(req.body.cart, req.body.couponCode);
    const manual = normalizeManualFields(req.body);
    if (!manual.gatewayTransactionId || !manual.senderAccountNumber) throw new PaymentValidationError("Sender number and TrxID are required.");
    const session = await createSession(req, totals);
    const sessionData = await redis.get<any>(`payment-session:${session}`);
    const orders = await createPaidOrders(sessionData, "BKASH", manual.gatewayTransactionId, "BDT", "UNDER_REVIEW", manual);
    res.status(201).json({ sessionId: session, orders, paymentStatus: "UNDER_REVIEW" });
  } catch (error) {
    next(error);
  }
};

export const submitNagadManual = async (req: any, res: Response, next: NextFunction) => {
  try {
    const config = await getSiteConfig();
    if (!config.nagadEnabled) throw new PaymentValidationError("Nagad payments are disabled.");
    if (isDemoPaymentLockEnabled(config.paymentDemoLock)) {
      return blockLegacyPaymentRoute(req, res, "NAGAD");
    }
    const totals = await calculateAuthoritativeTotals(req.body.cart, req.body.couponCode);
    const manual = normalizeManualFields(req.body);
    if (!manual.gatewayTransactionId || !manual.senderAccountNumber) throw new PaymentValidationError("Sender number and TrxID are required.");
    const session = await createSession(req, totals);
    const sessionData = await redis.get<any>(`payment-session:${session}`);
    const orders = await createPaidOrders(sessionData, "NAGAD", manual.gatewayTransactionId, "BDT", "UNDER_REVIEW", manual);
    res.status(201).json({ sessionId: session, orders, paymentStatus: "UNDER_REVIEW" });
  } catch (error) {
    next(error);
  }
};

export const submitBankTransfer = async (req: any, res: Response, next: NextFunction) => {
  try {
    const config = await getSiteConfig();
    if (!config.bankTransferEnabled) throw new PaymentValidationError("Bank transfer payments are disabled.");
    if (isDemoPaymentLockEnabled(config.paymentDemoLock)) {
      return blockLegacyPaymentRoute(req, res, "BANK_TRANSFER");
    }
    const totals = await calculateAuthoritativeTotals(req.body.cart, req.body.couponCode);
    const manual = normalizeManualFields(req.body);
    if (!manual.bankReferenceNumber || !manual.senderAccountNumber) throw new PaymentValidationError("Bank reference and sender account are required.");
    const session = await createSession(req, totals);
    const sessionData = await redis.get<any>(`payment-session:${session}`);
    const orders = await createPaidOrders(sessionData, "BANK_TRANSFER", manual.bankReferenceNumber, "BDT", "UNDER_REVIEW", manual);
    res.status(201).json({ sessionId: session, orders, paymentStatus: "UNDER_REVIEW" });
  } catch (error) {
    next(error);
  }
};

export const createBkashCheckout = async (req: any, res: Response, next: NextFunction) => {
  try {
    const totals = await calculateAuthoritativeTotals(req.body.cart, req.body.couponCode);
    const amount = totals.totalAmount * (await getSiteConfig()).usdToBdtRate;
    res.status(201).json({
      provider: "BKASH",
      amount: money(amount),
      currency: "BDT",
      instructions: "Use the server-side bKash Tokenized Checkout flow configured by BKASH_* environment variables.",
      paymentRequired: true,
    });
  } catch (error) {
    next(error);
  }
};

export const executeBkashPayment = async (_req: Request, res: Response) => {
  return blockLegacyPaymentRoute(_req, res, "BKASH");
};

export const createNagadCheckout = async (req: any, res: Response, next: NextFunction) => {
  try {
    const totals = await calculateAuthoritativeTotals(req.body.cart, req.body.couponCode);
    const amount = totals.totalAmount * (await getSiteConfig()).usdToBdtRate;
    res.status(201).json({
      provider: "NAGAD",
      amount: money(amount),
      currency: "BDT",
      instructions: "Use the server-side Nagad Checkout flow configured by NAGAD_* environment variables.",
      paymentRequired: true,
    });
  } catch (error) {
    next(error);
  }
};

export const verifyNagadPayment = async (req: Request, res: Response) => {
  return blockLegacyPaymentRoute(req, res, "NAGAD");
};

export const getSellerPayoutSettings = async (req: any, res: Response) => {
  const sellerId = req.seller?.id;
  const methods = await (prisma as any).seller_payout_methods.findMany({
    where: { sellerId },
    select: {
      id: true,
      method: true,
      label: true,
      maskedPaymentIdentifier: true,
      bankName: true,
      accountHolderName: true,
      isDefault: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
  });
  res.json({ settings: methods });
};

export const updateSellerPayoutSettings = async (_req: any, res: Response) => {
  return res.status(410).json({
    success: false,
    code: "PAYOUT_SETTINGS_ROUTE_RETIRED",
    message: "Use the masked seller payout methods endpoints.",
  });
};

const isSafeLabel = (value: unknown) =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.trim().length <= 60;

export const getSellerPayoutMethods = async (req: any, res: Response) => {
  const methods = await (prisma as any).seller_payout_methods.findMany({
    where: { sellerId: req.seller.id },
    select: {
      id: true,
      method: true,
      label: true,
      maskedPaymentIdentifier: true,
      bankName: true,
      accountHolderName: true,
      isDefault: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
  });
  return res.json({ methods });
};

export const addSellerPayoutMethod = async (req: any, res: Response, next: NextFunction) => {
  try {
    const sellerId = req.seller?.id;
    if (!sellerId) throw new PaymentValidationError("Seller account is required.", 401);

    const sensitiveFields = [
      "accountNumber",
      "cardNumber",
      "cvc",
      "cvv",
      "pin",
      "otp",
      "password",
      "secret",
    ];
    if (sensitiveFields.some((field) => field in (req.body || {}))) {
      throw new PaymentValidationError(
        "Full account, card, PIN, and secret values cannot be saved."
      );
    }

    const method = String(req.body?.method || "").toUpperCase();
    if (!["STRIPE", "BANK_TRANSFER", "BKASH", "NAGAD"].includes(method)) {
      throw new PaymentValidationError("Payout method is invalid.");
    }

    let maskedPaymentIdentifier = "";
    let bankName: string | null = null;
    let accountHolderName: string | null = null;
    let providerAccountId: string | null = null;

    if (method === "STRIPE") {
      const accountId = req.body?.providerAccountId;
      if (typeof accountId !== "string" || !/^acct_[A-Za-z0-9]{8,}$/.test(accountId)) {
        throw new PaymentValidationError("A valid Stripe Connect account ID is required.");
      }
      providerAccountId = accountId;
      maskedPaymentIdentifier = `acct_****${accountId.slice(-4)}`;
    } else if (method === "BANK_TRANSFER") {
      const last4 = req.body?.accountLast4;
      bankName = typeof req.body?.bankName === "string" ? req.body.bankName.trim() : null;
      accountHolderName =
        typeof req.body?.accountHolderName === "string"
          ? req.body.accountHolderName.trim()
          : null;
      if (
        typeof last4 !== "string" ||
        !/^\d{4}$/.test(last4) ||
        !bankName ||
        bankName.length > 80 ||
        !accountHolderName ||
        accountHolderName.length > 100
      ) {
        throw new PaymentValidationError("Enter a bank name, account holder, and last four digits.");
      }
      maskedPaymentIdentifier = `**** ${last4}`;
    } else {
      const walletNumber = req.body?.walletNumber;
      if (
        typeof walletNumber !== "string" ||
        !/^01[3-9]\d{8}$/.test(walletNumber)
      ) {
        throw new PaymentValidationError("Enter a valid Bangladesh wallet number.");
      }
      maskedPaymentIdentifier = `${walletNumber.slice(0, 2)}*******${walletNumber.slice(-2)}`;
    }

    const label = req.body?.label;
    if (label !== undefined && !isSafeLabel(label)) {
      throw new PaymentValidationError("Payout method label is invalid.");
    }

    const existing = await (prisma as any).seller_payout_methods.findFirst({
      where: { sellerId, method, maskedPaymentIdentifier },
      select: { id: true },
    });
    if (existing) {
      throw new PaymentValidationError("This payout method is already saved.", 409);
    }

    if (req.body?.isDefault === true) {
      await (prisma as any).seller_payout_methods.updateMany({
        where: { sellerId },
        data: { isDefault: false },
      });
    }

    const payoutMethod = await (prisma as any).seller_payout_methods.create({
      data: {
        sellerId,
        shopId: req.seller.shop?.id || req.seller.shopId || null,
        method,
        label: typeof label === "string" ? label.trim() : null,
        maskedPaymentIdentifier,
        providerAccountId,
        bankName,
        accountHolderName,
        isDefault: req.body?.isDefault === true,
      },
      select: {
        id: true,
        method: true,
        label: true,
        maskedPaymentIdentifier: true,
        bankName: true,
        accountHolderName: true,
        isDefault: true,
        createdAt: true,
      },
    });

    await writePaymentAudit({
      userId: sellerId,
      gateway: method,
      action: "SELLER_PAYOUT_METHOD_ADDED",
      ipAddress: getRequestIp(req),
      status: "PASSED",
      reason: "masked_payout_destination_saved",
      endpoint: req.originalUrl,
      userRole: "Seller",
    });
    return res.status(201).json({ method: payoutMethod });
  } catch (error) {
    next(error);
  }
};

export const deleteSellerPayoutMethod = async (req: any, res: Response, next: NextFunction) => {
  try {
    const sellerId = req.seller?.id;
    const methodId = req.params.methodId;
    if (!sellerId || !/^[a-f\d]{24}$/i.test(methodId)) {
      return res.status(400).json({ success: false, message: "Payout method ID is invalid." });
    }

    const existing = await (prisma as any).seller_payout_methods.findFirst({
      where: { id: methodId, sellerId },
      select: { id: true, method: true },
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: "Payout method not found." });
    }

    await (prisma as any).seller_payout_methods.delete({ where: { id: existing.id } });
    await writePaymentAudit({
      userId: sellerId,
      gateway: existing.method,
      action: "SELLER_PAYOUT_METHOD_REMOVED",
      ipAddress: getRequestIp(req),
      status: "PASSED",
      reason: "payout_destination_removed",
      endpoint: req.originalUrl,
      userRole: "Seller",
    });
    return res.json({ success: true });
  } catch (error) {
    return next(error);
  }
};

export const getSellerEarningsSummary = async (req: any, res: Response) => {
  const shopId = req.seller?.shop?.id || req.seller?.shopId;
  const sellerId = req.seller.id;
  if (!shopId) return res.status(400).json({ message: "Seller shop is required." });

  const entries = await (prisma as any).seller_ledger_entries.findMany({
    where: { shopId, sellerId },
  });

  const availableBalance = entries
    .filter((e: any) => e.status === "AVAILABLE")
    .reduce((sum: number, e: any) => sum + (e.entryType === "ORDER_CREDIT" ? e.netAmount : -e.netAmount), 0);

  const pendingClearance = entries
    .filter((e: any) => e.status === "PENDING")
    .reduce((sum: number, e: any) => sum + (e.entryType === "ORDER_CREDIT" ? e.netAmount : 0), 0);

  res.json({
    netAvailableBalance: money(availableBalance),
    pendingClearance: money(pendingClearance),
    ledgerHistory: entries,
  });
};

export const createSellerPayoutRequest = async (req: any, res: Response, next: NextFunction) => {
  try {
    const sellerId = req.seller.id;
    const shopId = req.seller.shop?.id || req.seller.shopId;
    const amount = money(Number(req.body.amount));
    if (!Number.isFinite(amount) || amount <= 0) throw new PaymentValidationError("Payout amount is invalid.");
    if (!shopId) throw new PaymentValidationError("Seller shop is required.");
    const method = String(req.body.method || "").toUpperCase() as "STRIPE" | "BKASH" | "NAGAD" | "BANK_TRANSFER";
    if (!["STRIPE", "BKASH", "NAGAD", "BANK_TRANSFER"].includes(method)) throw new PaymentValidationError("Payout method is invalid.");

    const destination = req.body.payoutMethodId
      ? await (prisma as any).seller_payout_methods.findFirst({
          where: { id: req.body.payoutMethodId, sellerId, method },
        })
      : await (prisma as any).seller_payout_methods.findFirst({
          where: { sellerId, method, isDefault: true },
        });
    if (!destination) {
      throw new PaymentValidationError(`Configure a ${method} payout destination first.`);
    }

    const entries = await (prisma as any).seller_ledger_entries.findMany({
      where: { shopId, sellerId },
    });
    const availableBalance = entries
      .filter((e: any) => e.status === "AVAILABLE")
      .reduce((sum: number, e: any) => sum + (e.entryType === "ORDER_CREDIT" ? e.netAmount : -e.netAmount), 0);

    if (amount > money(availableBalance)) throw new PaymentValidationError("Payout amount exceeds available balance.");

    const payout = await (prisma as any).$transaction(async (tx: any) => {
      const p = await tx.payout_requests.create({
        data: {
          sellerId,
          shopId,
          amount,
          currency: "BDT",
          method,
          accountSnapshot: {
            method,
            maskedPaymentIdentifier: destination.maskedPaymentIdentifier,
            bankName: destination.bankName,
            accountHolderName: destination.accountHolderName,
          },
          status: "REQUESTED",
        },
      });

      await tx.seller_ledger_entries.create({
        data: {
          shopId,
          sellerId,
          orderId: null,
          payoutRequestId: p.id,
          entryType: "PAYOUT_DEBIT",
          grossAmount: amount,
          netAmount: amount,
          status: "PENDING",
          description: `Payout Request #${p.id}`,
        },
      });
      return p;
    });

    await writePaymentAudit({
      userId: sellerId,
      gateway: method,
      action: "SELLER_PAYOUT_REQUEST_CREATED",
      ipAddress: getRequestIp(req),
      status: "PASSED",
      currency: "BDT",
      totalAmount: amount,
      maskedPaymentIdentifier: destination.maskedPaymentIdentifier,
      reason: "payout_request_queued_and_ledger_debit_reserved",
      endpoint: req.originalUrl,
      userRole: "Seller",
    });

    res.status(201).json({
      payout,
      message: "Payout request queued.",
    });
  } catch (error) {
    next(error);
  }
};

export const getAdminPaymentOverview = async (_req: Request, res: Response) => {
  const orders = await (prisma as any).orders.findMany();
  const paid = orders.filter((order: any) => order.paymentStatus === "PAID");
  const totalsByCurrency = paid.reduce<
    Record<string, { totalVolume: number; platformCommissionEarned: number }>
  >((totals, order: any) => {
    const currency = order.currency === "BDT" ? "BDT" : "USD";
    const currencyTotals = (totals[currency] ||= {
      totalVolume: 0,
      platformCommissionEarned: 0,
    });
    currencyTotals.totalVolume += Number(order.totalAmount || 0);
    currencyTotals.platformCommissionEarned += Number(
      order.platformFeeAmount || 0
    );
    return totals;
  }, {});
  const gatewayBreakdown = (["STRIPE_CARD", "STRIPE", "BKASH", "NAGAD", "BANK_TRANSFER"] as PaymentMethod[]).reduce<Record<string, number>>((result, method) => {
    result[method] = paid
      .filter(
        (order: any) =>
          order.paymentMethod === method && order.currency !== "BDT"
      )
      .reduce(
        (sum: number, order: any) => sum + Number(order.totalAmount || 0),
        0
      );
    return result;
  }, {});
  const gatewayBreakdownByCurrency = (["STRIPE_CARD", "STRIPE", "BKASH", "NAGAD", "BANK_TRANSFER"] as PaymentMethod[]).reduce<Record<string, Record<string, number>>>((result, method) => {
    result[method] = paid
      .filter((order: any) => order.paymentMethod === method)
      .reduce((currencies: Record<string, number>, order: any) => {
        const currency = order.currency === "BDT" ? "BDT" : "USD";
        currencies[currency] =
          (currencies[currency] || 0) + Number(order.totalAmount || 0);
        return currencies;
      }, {});
    return result;
  }, {});
  const pendingVerifications = orders.filter((order: any) =>
    ["PENDING_VERIFICATION", "UNDER_REVIEW"].includes(order.paymentStatus)
  ).length;
  const payouts = await (prisma as any).payout_requests.findMany({ where: { status: "PENDING" } });
  const config = await getSiteConfig();
  const blockedAttempts = await (prisma as any).payment_audit_logs.count({
    where: { status: "BLOCKED" },
  });
  res.json({
    totalVolume: money(totalsByCurrency.USD?.totalVolume || 0),
    platformCommissionEarned: money(
      totalsByCurrency.USD?.platformCommissionEarned || 0
    ),
    totalsByCurrency: Object.fromEntries(
      Object.entries(totalsByCurrency).map(([currency, totals]) => [
        currency,
        {
          totalVolume: money(totals.totalVolume),
          platformCommissionEarned: money(totals.platformCommissionEarned),
        },
      ])
    ),
    gatewayBreakdown,
    gatewayBreakdownByCurrency,
    pendingVerifications,
    pendingSellerPayouts: payouts.length,
    blockedAttempts,
    demoLocked: isDemoPaymentLockEnabled(config.paymentDemoLock),
  });
};

export const getAdminPaymentAttempts = async (_req: Request, res: Response) => {
  const attempts = await (prisma as any).payment_audit_logs.findMany({
    where: {
      action: { in: ["CHECKOUT_VALIDATION", "DEMO_PAYMENT_LOCKED", "PAYMENT_EXECUTION"] },
    },
    select: {
      id: true,
      userId: true,
      orderId: true,
      checkoutSessionId: true,
      gateway: true,
      paymentMethod: true,
      currency: true,
      totalAmount: true,
      maskedPaymentIdentifier: true,
      action: true,
      status: true,
      reason: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  return res.json({ attempts });
};

export const getAdminPaymentAuditLogs = async (_req: Request, res: Response) => {
  const logs = await (prisma as any).payment_audit_logs.findMany({
    select: {
      id: true,
      userId: true,
      orderId: true,
      checkoutSessionId: true,
      gateway: true,
      paymentMethod: true,
      currency: true,
      totalAmount: true,
      maskedPaymentIdentifier: true,
      action: true,
      ipAddress: true,
      status: true,
      reason: true,
      createdAt: true,
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return res.json({ logs });
};

export const verifyAdminPayment = async (req: any, res: Response, next: NextFunction) => {
  try {
    const { orderId } = req.params;
    const decision = String(req.body.decision || "").toUpperCase();
    if (!["APPROVE", "REJECT"].includes(decision)) throw new PaymentValidationError("Decision must be APPROVE or REJECT.");
    const order = await (prisma as any).orders.findUnique({ where: { id: orderId } });
    if (!order) throw new PaymentValidationError("Order not found.");
    if (order.paymentStatus !== "UNDER_REVIEW") throw new PaymentValidationError("Only under-review payments can be verified.");

    if (decision === "APPROVE" && isDemoPaymentLockEnabled((await getSiteConfig()).paymentDemoLock)) {
      await writePaymentAudit({
        userId: req.admin?.id,
        orderId,
        gateway: order.paymentMethod,
        paymentMethod: order.paymentMethod,
        currency: order.currency,
        totalAmount: order.totalAmount,
        maskedPaymentIdentifier: order.maskedPaymentIdentifier,
        action: "ADMIN_PAYMENT_APPROVAL_BLOCKED",
        ipAddress: getRequestIp(req),
        status: "BLOCKED",
        reason: "demo_mode_prevents_paid_status",
        endpoint: req.originalUrl,
        userRole: "Admin",
      });
      return res.status(403).json({
        success: false,
        demoLocked: true,
        status: "DEMO_PAYMENT_BLOCKED",
        code: "DEMO_MODE_FINAL_CHARGE_LOCKED",
        message: "Payments cannot be marked PAID while Demo Mode is locked.",
      });
    }

    if (decision === "REJECT") {
      const rejected = await prisma.$transaction(async (tx) => {
        const updatedOrder = await tx.orders.update({
          where: { id: orderId },
          data: {
            paymentStatus: "FAILED",
            verifiedByAdminId: req.admin?.id || null,
            verifiedAt: new Date(),
          },
        });
        await recordDomainEvent(tx, {
          eventType: "order.status_changed",
          aggregateType: "order",
          aggregateId: updatedOrder.id,
          payload: {
            orderId: updatedOrder.id,
            userId: updatedOrder.userId,
            fromStatus: order.paymentStatus,
            toStatus: updatedOrder.paymentStatus,
            actorId: req.admin?.id || "admin",
            actorRole: "admin",
            statusKind: "payment",
          },
        });
        return updatedOrder;
      });
      return res.json({ order: rejected });
    }

    const items: any[] = Array.isArray(order.cart) ? order.cart : [];
    const approved = await prisma.$transaction(async (tx) => {
      for (const item of items) {
        const quantity = Number(item.quantity);
        const updated = await tx.products.updateMany({
          where: { id: item.id, stock: { gte: quantity } },
          data: { stock: { decrement: quantity } },
        });
        if (updated.count !== 1) {
          throw new PaymentValidationError(
            `Insufficient stock for ${item.title || item.id}.`
          );
        }
      }
      const updatedOrder = await tx.orders.update({
        where: { id: orderId },
        data: {
          paymentStatus: "PAID",
          verifiedByAdminId: req.admin?.id || null,
          verifiedAt: new Date(),
        },
      });
      await recordDomainEvent(tx, {
        eventType: "order.status_changed",
        aggregateType: "order",
        aggregateId: updatedOrder.id,
        payload: {
          orderId: updatedOrder.id,
          userId: updatedOrder.userId,
          fromStatus: order.paymentStatus,
          toStatus: updatedOrder.paymentStatus,
          actorId: req.admin?.id || "admin",
          actorRole: "admin",
          statusKind: "payment",
        },
      });
      return updatedOrder;
    });
    res.json({ order: approved });
  } catch (error) {
    next(error);
  }
};

export const getAdminPayoutRequests = async (_req: Request, res: Response) => {
  res.json({ payouts: await (prisma as any).payout_requests.findMany({ orderBy: { createdAt: "desc" } }) });
};

export const updateAdminPayoutRequest = async (req: any, res: Response, next: NextFunction) => {
  try {
    const decision = String(req.body.decision || "").toUpperCase();
    if (!["APPROVE", "PAID", "REJECT"].includes(decision)) throw new PaymentValidationError("Invalid payout decision.");
    if (
      decision === "PAID" &&
      isDemoPaymentLockEnabled((await getSiteConfig()).paymentDemoLock)
    ) {
      await writePaymentAudit({
        userId: req.admin?.id,
        gateway: "PAYOUT",
        action: "ADMIN_PAYOUT_DISBURSEMENT_BLOCKED",
        ipAddress: getRequestIp(req),
        status: "BLOCKED",
        reason: "demo_mode_prevents_payout_disbursement",
        endpoint: req.originalUrl,
        userRole: "Admin",
      });
      return res.status(403).json({
        success: false,
        demoLocked: true,
        code: "DEMO_MODE_PAYOUT_LOCKED",
        message: "Payout disbursement is locked in Demo Mode.",
      });
    }
    const status = decision === "REJECT" ? "REJECTED" : decision === "APPROVE" ? "APPROVED" : "PAID";
    const payout = await (prisma as any).$transaction(async (tx: any) => {
      const updatedPayout = await tx.payout_requests.update({
        where: { id: req.params.requestId },
        data: {
          status,
          adminNote: req.body.adminNote || null,
          transactionReference: req.body.transactionReference || null,
          processedAt: status === "PAID" || status === "REJECTED" ? new Date() : null,
        },
      });

      if (status === "PAID") {
        // Promote PAYOUT_DEBIT from PENDING to PAID_OUT
        await tx.seller_ledger_entries.updateMany({
          where: {
            payoutRequestId: updatedPayout.id,
            entryType: "PAYOUT_DEBIT",
          },
          data: {
            status: "PAID_OUT",
            description: `Payout Request #${updatedPayout.id} - Disbursed & Settled`,
          },
        });
      } else if (status === "REJECTED") {
        // Reverse/cancel the PAYOUT_DEBIT if rejected
        await tx.seller_ledger_entries.updateMany({
          where: {
            payoutRequestId: updatedPayout.id,
            entryType: "PAYOUT_DEBIT",
          },
          data: {
            status: "REVERSED",
            description: `Payout Request #${updatedPayout.id} - Rejected & Refunded to balance`,
          },
        });
      }

      return updatedPayout;
    });
    res.json({ payout });
  } catch (error) {
    next(error);
  }
};

export const getAdminPaymentSettings = async (_req: Request, res: Response) => {
  const settings = await getSiteConfig();
  return res.json({
    settings,
    demoLocked: isDemoPaymentLockEnabled(settings.paymentDemoLock),
    environmentLockEnforced:
      process.env.PAYMENT_DEMO_LOCK?.trim().toLowerCase() !== "false",
  });
};

export const updateAdminPaymentSettings = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const config = await getSiteConfig();
    if (
      req.body.platformCommissionPercentage !== undefined &&
      Number(req.body.platformCommissionPercentage) !== PLATFORM_FEE_PERCENTAGE
    ) {
      throw new PaymentValidationError("Platform commission is fixed at 10%.");
    }
    const data = {
      stripeEnabled: typeof req.body.stripeEnabled === "boolean" ? req.body.stripeEnabled : config.stripeEnabled,
      bkashEnabled: typeof req.body.bkashEnabled === "boolean" ? req.body.bkashEnabled : config.bkashEnabled,
      nagadEnabled: typeof req.body.nagadEnabled === "boolean" ? req.body.nagadEnabled : config.nagadEnabled,
      bankTransferEnabled: typeof req.body.bankTransferEnabled === "boolean" ? req.body.bankTransferEnabled : config.bankTransferEnabled,
      paymentDemoLock: typeof req.body.paymentDemoLock === "boolean" ? req.body.paymentDemoLock : config.paymentDemoLock,
      apiMode: req.body.apiMode || config.apiMode,
      usdToBdtRate: Number(req.body.usdToBdtRate ?? config.usdToBdtRate),
      platformCommissionPercentage: PLATFORM_FEE_PERCENTAGE,
      officialBkashNumber: req.body.officialBkashNumber ?? config.officialBkashNumber,
      officialNagadNumber: req.body.officialNagadNumber ?? config.officialNagadNumber,
      companyBankDetails: req.body.companyBankDetails ?? config.companyBankDetails,
    };
    if (!Number.isFinite(data.usdToBdtRate) || data.usdToBdtRate <= 0) throw new PaymentValidationError("USD-BDT rate is invalid.");
    if (data.platformCommissionPercentage < 0 || data.platformCommissionPercentage > 100) throw new PaymentValidationError("Commission percentage is invalid.");
    const existing = await (prisma as any).site_config.findFirst({
      select: { id: true },
    });
    const settings = existing
      ? await (prisma as any).site_config.update({
          where: { id: existing.id },
          data,
          select: siteConfigSelect,
        })
      : await (prisma as any).site_config.create({
          data: { categories: [], subCategories: {}, ...data },
          select: siteConfigSelect,
        });
    await writePaymentAudit({
      userId: (req as any).admin?.id,
      gateway: "ADMIN",
      action: "ADMIN_PAYMENT_GATEWAY_SETTINGS_UPDATED",
      ipAddress: getRequestIp(req),
      status: "PASSED",
      reason: "gateway_controls_updated",
      endpoint: req.originalUrl,
      userRole: "Admin",
    });
    return res.json({
      settings,
      demoLocked: isDemoPaymentLockEnabled(settings.paymentDemoLock),
      environmentLockEnforced:
        process.env.PAYMENT_DEMO_LOCK?.trim().toLowerCase() !== "false",
    });
  } catch (error) {
    next(error);
  }
};
