import { Request, NextFunction, Response } from "express";
import { PrismaClient } from "@prisma/client";
import {
  isDemoCredentialValue,
  isDemoPaymentLockEnabled,
  isPrismaDataConversionError,
  paymentRedis,
  writePaymentAudit,
} from "../utils/paymentSecurity";
// Local ValidationError to avoid missing identifier when a shared error class isn't available.
class ValidationError extends Error {
  status: number;
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
    this.status = 400;
  }
}
import Stripe from "stripe";
import bcrypt from "bcryptjs";
import { canTransitionDelivery } from "../utils/orderStateMachine";
import { recordDomainEvent } from "../../../E-Commerce-BG/src/utils/domainEvents";

const prisma = new PrismaClient();

let stripeClient: Stripe | null = null;

const getStripeClient = () => {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secretKey || isDemoCredentialValue(secretKey)) {
    throw new ValidationError("Stripe is not configured with live credentials.");
  }

  stripeClient ??= new Stripe(secretKey, {
    apiVersion: "2026-06-24.dahlia",
  });

  return stripeClient;
};

const redisClient = paymentRedis;

const DELIVERY_STATUSES = [
  "Ordered",
  "Packed",
  "Shipped",
  "Out for Delivery",
  "Delivered",
] as const;
const SELLER_EARNING_RATE = 0.9;
const ADMIN_FEE_RATE = 0.1;

const getOrderLookupConditions = (orderId: string) => {
  const conditions: any[] = [
    { paymentSessionId: orderId },
    { paymentIntentId: orderId },
  ];

  if (/^[a-f\d]{24}$/i.test(orderId)) {
    conditions.unshift({ id: orderId });
  }

  return conditions;
};

const getOrderShippingAddress = async (order: {
  shippingAddressId?: string | null;
  userId: string;
}) => {
  if (!order.shippingAddressId) {
    return null;
  }

  return prisma.user_addresses.findFirst({
    where: {
      id: order.shippingAddressId,
      userId: order.userId,
    },
    select: {
      id: true,
      label: true,
      name: true,
      street: true,
      city: true,
      zip: true,
      country: true,
      isDefault: true,
    },
  });
};

const toMoneyAmount = (value: number) => Number(value.toFixed(2));

const getOrderPaymentTotal = (order: { totalAmount?: number | null }) => {
  const totalAmount = Number(order.totalAmount || 0);

  return Number.isFinite(totalAmount) ? totalAmount : 0;
};

const getCartItemCount = (cart: unknown) => {
  if (!Array.isArray(cart)) {
    return 0;
  }

  return cart.reduce((total, item: any) => {
    const quantity = Number(item?.quantity || 0);
    return total + (Number.isFinite(quantity) ? quantity : 0);
  }, 0);
};

const enrichOrderCartItems = async (cart: unknown) => {
  if (!Array.isArray(cart)) {
    return [];
  }

  const productIds = cart
    .map((item: any) => item?.id || item?.productId)
    .filter((id: unknown): id is string => typeof id === "string" && id.length > 0);

  if (productIds.length === 0) {
    return cart;
  }

  const products = await prisma.products.findMany({
    where: {
      id: {
        in: [...new Set(productIds)],
      },
    },
    select: {
      id: true,
      title: true,
      slug: true,
      images: true,
      sale_price: true,
      regular_price: true,
    },
  });
  const productById = new Map(products.map((product) => [product.id, product]));

  return cart.map((item: any) => {
    const product = productById.get(item?.id || item?.productId);

    return {
      ...item,
      product,
      title: item?.title || product?.title || "Product",
      images: item?.images || product?.images || [],
      sale_price: item?.sale_price ?? product?.sale_price ?? 0,
      regular_price: item?.regular_price ?? product?.regular_price ?? 0,
    };
  });
};

const getTrackingSteps = (deliveryStatus?: string | null) => {
  const currentIndex = Math.max(
    DELIVERY_STATUSES.findIndex((status) => status === deliveryStatus),
    0
  );

  return DELIVERY_STATUSES.map((status, index) => ({
    label: status,
    completed: index <= currentIndex,
    current: index === currentIndex,
  }));
};

const mapOrderToSellerPayment = (order: any) => {
  const totalAmount = getOrderPaymentTotal(order);

  return {
    id: order.id,
    orderId: order.id,
    buyer: order.user,
    buyerName: order.user?.name || order.user?.email || "Unknown Buyer",
    buyerEmail: order.user?.email || null,
    totalAmount: toMoneyAmount(totalAmount),
    sellerEarning: toMoneyAmount(totalAmount * SELLER_EARNING_RATE),
    adminFee: toMoneyAmount(totalAmount * ADMIN_FEE_RATE),
    status: order.paymentStatus || "Paid",
    paymentIntentId: order.paymentIntentId,
    paymentSessionId: order.paymentSessionId,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
};

const formatAdminOrderId = (id: string) =>
  `#${String(id || "").slice(-6).toUpperCase()}`;

const formatAdminOrderDate = (value: Date | string) => {
  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "";
  }

  return [
    String(date.getDate()).padStart(2, "0"),
    String(date.getMonth() + 1).padStart(2, "0"),
    date.getFullYear(),
  ].join("/");
};

const formatAdminPaymentCurrency = (value: number, currency = "USD") =>
  `${currency === "BDT" ? "BDT " : "$"}${Number(value || 0).toFixed(2)}`;

const mapOrderToAdminPayment = (order: any) => {
  const totalAmount = getOrderPaymentTotal(order);
  const adminFee = toMoneyAmount(totalAmount * ADMIN_FEE_RATE);
  const sellerEarnings = toMoneyAmount(totalAmount * SELLER_EARNING_RATE);
  const currency = order.currency === "BDT" ? "BDT" : "USD";

  return {
    id: order.id,
    orderId: formatAdminOrderId(order.id),
    shop: order.shop?.name || "Unknown shop",
    buyer: order.user?.name || order.user?.email || "Unknown buyer",
    adminFee: formatAdminPaymentCurrency(adminFee, currency),
    adminFeeValue: adminFee,
    sellerEarnings: formatAdminPaymentCurrency(sellerEarnings, currency),
    sellerEarningsValue: sellerEarnings,
    total: formatAdminPaymentCurrency(totalAmount, currency),
    totalValue: toMoneyAmount(totalAmount),
    currency,
    paymentStatus: order.paymentStatus || "Pending",
    date: formatAdminOrderDate(order.createdAt),
    createdAt: order.createdAt,
  };
};

const mapOrderToAdminOrder = (order: any) => ({
  id: order.id,
  orderId: formatAdminOrderId(order.id),
  shop: order.shop?.name || "Unknown shop",
  buyer: order.user?.name || order.user?.email || "Unknown buyer",
  total: `$${getOrderPaymentTotal(order).toFixed(2)}`,
  status: order.paymentStatus || "Pending",
  date: formatAdminOrderDate(order.createdAt),
});

const matchesAdminOrderSearch = (order: ReturnType<typeof mapOrderToAdminOrder>, search: string) => {
  if (!search) {
    return true;
  }

  const searchableText = [
    order.orderId,
    order.shop,
    order.buyer,
    order.total,
    order.status,
    order.date,
  ]
    .join(" ")
    .toLowerCase();

  return searchableText.includes(search.toLowerCase());
};

const matchesAdminPaymentSearch = (
  payment: ReturnType<typeof mapOrderToAdminPayment>,
  search: string
) => {
  if (!search) {
    return true;
  }

  const searchableText = [
    payment.orderId,
    payment.shop,
    payment.buyer,
    payment.adminFee,
    payment.sellerEarnings,
    payment.total,
    payment.paymentStatus,
    payment.date,
  ]
    .join(" ")
    .toLowerCase();

  return searchableText.includes(search.toLowerCase());
};

const paginateAdminPayments = <T,>(items: T[], page: number, limit: number) => {
  const requestedPage = Number(page || 1);
  const requestedLimit = Number(limit || 10);
  const safePage = Number.isFinite(requestedPage)
    ? Math.max(requestedPage, 1)
    : 1;
  const safeLimit = Number.isFinite(requestedLimit)
    ? Math.min(Math.max(requestedLimit, 1), 100)
    : 10;
  const totalPages = Math.max(Math.ceil(items.length / safeLimit), 1);
  const currentPage = Math.min(safePage, totalPages);
  const startIndex = (currentPage - 1) * safeLimit;

  return {
    payments: items.slice(startIndex, startIndex + safeLimit),
    pagination: {
      page: currentPage,
      limit: safeLimit,
      totalPayments: items.length,
      totalPages,
    },
  };
};

const getAdminPaymentSummary = (
  payments: ReturnType<typeof mapOrderToAdminPayment>[]
) => {
  const totalsByCurrency = payments.reduce<
    Record<string, { revenue: number; adminFees: number; sellerEarnings: number }>
  >((totals, payment) => {
    const currencyTotals = (totals[payment.currency] ||= {
      revenue: 0,
      adminFees: 0,
      sellerEarnings: 0,
    });
    currencyTotals.revenue += payment.totalValue;
    currencyTotals.adminFees += payment.adminFeeValue;
    currencyTotals.sellerEarnings += payment.sellerEarningsValue;
    return totals;
  }, {});
  const usdTotals = totalsByCurrency.USD || {
    revenue: 0,
    adminFees: 0,
    sellerEarnings: 0,
  };

  return {
    totalsByCurrency: Object.fromEntries(
      Object.entries(totalsByCurrency).map(([currency, totals]) => [
        currency,
        {
          totalRevenue: formatAdminPaymentCurrency(totals.revenue, currency),
          totalAdminFees: formatAdminPaymentCurrency(totals.adminFees, currency),
          totalSellerEarnings: formatAdminPaymentCurrency(
            totals.sellerEarnings,
            currency
          ),
        },
      ])
    ),
    totalRevenue: formatAdminPaymentCurrency(usdTotals.revenue),
    totalAdminFees: formatAdminPaymentCurrency(usdTotals.adminFees),
    totalSellerEarnings: formatAdminPaymentCurrency(usdTotals.sellerEarnings),
  };
};

const parseStoredSession = <T>(value: unknown): T => {
  if (typeof value === "string") {
    return JSON.parse(value) as T;
  }

  if (value && typeof value === "object") {
    return value as T;
  }

  throw new ValidationError("Invalid payment session data.");
};

export const createPaymentIntent = async (req: any, res: Response) => {
  await writePaymentAudit({
    userId: req.user?.id,
    gateway: "STRIPE_CARD",
    paymentMethod: "STRIPE_CARD",
    action: "LEGACY_PAYMENT_INTENT_BLOCKED",
    ipAddress: req.ip,
    status: "BLOCKED",
    reason: "untrusted_amount_legacy_payment_flow_disabled",
    endpoint: req.originalUrl,
  });
  return res.status(403).json({
    success: false,
    demoLocked: true,
    status: "DEMO_PAYMENT_BLOCKED",
    code: "DEMO_MODE_FINAL_CHARGE_LOCKED",
    gateway: "STRIPE_CARD",
    message: "Use the server-prepared checkout flow. No charge was made.",
  });
};

export const createPaymentSession = async (req: any, res: Response) => {
  await writePaymentAudit({
    userId: req.user?.id,
    gateway: "CHECKOUT",
    action: "LEGACY_CHECKOUT_SESSION_BLOCKED",
    ipAddress: req.ip,
    status: "BLOCKED",
    reason: "client_price_legacy_checkout_disabled",
    endpoint: req.originalUrl,
  });
  return res.status(410).json({
    success: false,
    code: "LEGACY_CHECKOUT_ROUTE_RETIRED",
    message: "Use POST /api/payments/prepare-checkout.",
  });
};

// verifying payment session
export const verifyingPaymentSession = async (_req: Request, res: Response) =>
  res.status(410).json({
    success: false,
    code: "LEGACY_CHECKOUT_ROUTE_RETIRED",
    message: "Use the checkout session returned by POST /api/payments/prepare-checkout.",
  });

// create order
type OrderCartItem = {
  id: string;
  title?: string;
  name?: string;
  shopId: string;
  quantity: number;
  sale_price: number;
};

type PaymentSessionData = {
  userId: string;
  cart: OrderCartItem[];
  totalAmount?: number;
  shippingAddressId?: string | null;
  coupon?: {
    discountedProductId?: string;
    discountPercent?: number;
    discountAmount?: number;
  } | null;
};

const createOrdersForPaymentSession = async (params: {
  paymentIntent: Stripe.PaymentIntent;
  sessionId: string;
  userId: string;
  session: PaymentSessionData;
}) => {
  const { paymentIntent, sessionId, userId, session } = params;
  const { cart, coupon } = session;

  if (!Array.isArray(cart) || cart.length === 0) {
    throw new ValidationError("Invalid payment session cart");
  }

  if (session.userId !== userId) {
    throw new ValidationError("Payment session does not belong to this user.");
  }

  const user = await prisma.users.findUnique({
    where: { id: userId },
    select: { id: true, name: true, email: true },
  });

  if (!user) {
    throw new ValidationError("User not found");
  }

  const shopGrouped = cart.reduce<Record<string, OrderCartItem[]>>(
    (acc, item) => {
      if (!acc[item.shopId]) {
        acc[item.shopId] = [];
      }
      acc[item.shopId].push(item);
      return acc;
    },
    {}
  );
  const orders: any[] = [];

  for (const [shopId, orderItems] of Object.entries(shopGrouped)) {
    const existingOrder = await prisma.orders.findFirst({
      where: {
        shopId,
        paymentIntentId: paymentIntent.id,
      },
    });

    if (existingOrder) {
      orders.push(existingOrder);
      continue;
    }

    let orderTotal = orderItems.reduce(
      (sum, item) => sum + item.quantity * item.sale_price,
      0
    );

    if (coupon?.discountedProductId) {
      const discountedItem = orderItems.find(
        (item) => item.id === coupon.discountedProductId
      );

      if (discountedItem) {
        const discount =
          (coupon.discountPercent || 0) > 0
            ? (discountedItem.sale_price *
                discountedItem.quantity *
                (coupon.discountPercent || 0)) /
              100
            : coupon.discountAmount || 0;

        orderTotal = Math.max(orderTotal - discount, 0);
      }
    }

    const order = await prisma.$transaction(async (tx) => {
      for (const item of orderItems) {
        const quantity = Number(item.quantity);
        const updated = await tx.products.updateMany({
          where: { id: item.id, stock: { gte: quantity } },
          data: { stock: { decrement: quantity } },
        });
        if (updated.count !== 1) {
          throw new ValidationError(
            `Insufficient stock for ${item.title || item.id}.`
          );
        }
      }

      const createdOrder = await tx.orders.create({
        data: {
          userId,
          shopId,
          cart: orderItems,
          idempotencyKey: `${sessionId}:${shopId}`,
          totalAmount: orderTotal,
          coupon: coupon || null,
          paymentIntentId: paymentIntent.id,
          paymentSessionId: sessionId,
          paymentStatus: "Paid",
          deliveryStatus: "Ordered",
          shippingAddressId: session.shippingAddressId || null,
        },
      });

      // Create ledger entries for the order: ORDER_CREDIT and PLATFORM_FEE
      const platformFeeAmount = toMoneyAmount(orderTotal * ADMIN_FEE_RATE);
      const sellerNetAmount = toMoneyAmount(orderTotal * SELLER_EARNING_RATE);

      await tx.seller_ledger_entries.createMany({
        data: [
          {
            shopId,
            sellerId: (await tx.shops.findUnique({ where: { id: shopId }, select: { sellerId: true } }))?.sellerId || "",
            orderId: createdOrder.id,
            entryType: "ORDER_CREDIT",
            grossAmount: orderTotal,
            platformFee: 0,
            netAmount: sellerNetAmount,
            currency: "BDT",
            status: "PENDING",
            description: `Order ${createdOrder.id} - Credit for goods sold`,
          },
          {
            shopId,
            sellerId: (await tx.shops.findUnique({ where: { id: shopId }, select: { sellerId: true } }))?.sellerId || "",
            orderId: createdOrder.id,
            entryType: "PLATFORM_FEE",
            grossAmount: 0,
            platformFee: platformFeeAmount,
            netAmount: -platformFeeAmount,
            currency: "BDT",
            status: "PENDING",
            description: `Order ${createdOrder.id} - Platform fee (10%)`,
          },
        ],
      });

      await recordDomainEvent(tx, {
        eventType: "order.created",
        aggregateType: "order",
        aggregateId: createdOrder.id,
        payload: {
          orderId: createdOrder.id,
          userId,
          shopId,
          paymentSessionId: sessionId,
          totalAmount: orderTotal,
        },
      });
      return createdOrder;
    });

    orders.push(order);
  }

  await redisClient.del(`payment-session:${sessionId}`);

  return orders;
};

export const createOrder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const stripe = getStripeClient();
    const stripeSignature = req.headers["stripe-signature"];

    if (!stripeSignature) {
      return res.status(400).send("Missing Stripe Signature");
    }

    const rawBody = (req as any).rawBody;

    if (!rawBody) {
      return res.status(400).send("Missing raw request body");
    }

    let event: Stripe.Event;
    try {
      event = stripe.webhooks.constructEvent(
        rawBody,
        stripeSignature,
        process.env.STRIPE_WEBHOOK_SECRET!
      );
    } catch (err: any) {
      console.error("Webhook signature verification failed.", err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event.type !== "payment_intent.succeeded") {
      return res.status(200).json({ received: true });
    }

    const paymentIntent = event.data.object as Stripe.PaymentIntent;
    const sessionId = paymentIntent.metadata.sessionId;
    const userId = paymentIntent.metadata.userId;

    if (!sessionId || !userId) {
      return res.status(400).send("Missing payment metadata");
    }

    const processedEvent = await (prisma as any).processed_webhook_events.findUnique({
      where: { eventId: event.id },
    });
    if (processedEvent) {
      return res.status(200).json({ received: true });
    }

    let paymentConfig: { paymentDemoLock: boolean } | null = null;
    try {
      paymentConfig = await prisma.site_config.findFirst({
        select: { paymentDemoLock: true },
      });
    } catch (error) {
      if (!isPrismaDataConversionError(error)) throw error;
      console.warn(
        "Unable to decode legacy payment config; keeping demo payment locked."
      );
    }
    if (isDemoPaymentLockEnabled(paymentConfig?.paymentDemoLock !== false)) {
      await writePaymentAudit({
        userId,
        checkoutSessionId: sessionId,
        gateway: "STRIPE_CARD",
        paymentMethod: "STRIPE_CARD",
        currency: "USD",
        totalAmount: Number(paymentIntent.amount_received || paymentIntent.amount) / 100,
        action: "STRIPE_WEBHOOK_IGNORED",
        ipAddress: req.ip,
        status: "BLOCKED",
        reason: "demo_mode_prevents_paid_order_creation",
        endpoint: req.originalUrl,
      });
      await (prisma as any).processed_webhook_events.create({
        data: { eventId: event.id, gateway: "STRIPE" },
      });
      return res.status(200).json({ received: true, demoLocked: true });
    }

    const sessionKey = `payment-session:${sessionId}`;
    const sessionData = await redisClient.get<unknown>(sessionKey);

    if (!sessionData) {
      await (prisma as any).processed_webhook_events.create({
        data: { eventId: event.id, gateway: "STRIPE" },
      });
      return res.status(200).send("No session found, skipping order creation");
    }

    const session = parseStoredSession<PaymentSessionData>(sessionData);
    await createOrdersForPaymentSession({
      paymentIntent,
      sessionId,
      userId,
      session,
    });

    await (prisma as any).processed_webhook_events.create({
      data: { eventId: event.id, gateway: "STRIPE" },
    });
    return res.status(200).json({
      received: true,
      message: "Order processed successfully",
    });
  } catch (error) {
    return next(error);
  }
};

export const confirmPaymentSession = async (req: any, res: Response) => {
  if (req.role !== "user" || !req.user?.id) {
    return res.status(403).json({
      success: false,
      message: "Only customers can confirm checkout.",
    });
  }

  const demoLocked = isDemoPaymentLockEnabled();
  await writePaymentAudit({
    userId: req.user.id,
    gateway: "STRIPE_CARD",
    paymentMethod: "STRIPE_CARD",
    action: "LEGACY_PAYMENT_CONFIRMATION_BLOCKED",
    ipAddress: req.ip,
    status: "BLOCKED",
    reason: demoLocked
      ? "demo_mode_prevents_paid_order_creation"
      : "legacy_confirmation_route_retired",
    endpoint: req.originalUrl,
  });

  return res.status(demoLocked ? 403 : 410).json({
    success: false,
    demoLocked,
    status: demoLocked ? "DEMO_PAYMENT_BLOCKED" : undefined,
    code: demoLocked
      ? "DEMO_MODE_FINAL_CHARGE_LOCKED"
      : "LEGACY_CHECKOUT_ROUTE_RETIRED",
    gateway: "STRIPE_CARD",
    message: demoLocked
      ? "Payment confirmation is locked in Demo Mode. No charge or paid order was created."
      : "Use the prepared checkout execution route.",
  });
};

// get logged-in user's orders
export const getUserOrders = async (req: any, res: Response, next: NextFunction) => {
  try {
    if (req.role !== "user" || !req.user?.id) {
      return res.status(403).json({
        success: false,
        message: "Only users can view their orders.",
      });
    }

    const orders = await prisma.orders.findMany({
      where: {
        userId: req.user.id,
      },
      include: {
        shop: {
          select: {
            id: true,
            name: true,
            address: true,
            category: true,
            avatar: true,
          },
        },
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    const ordersWithAddress = await Promise.all(
      orders.map(async (order) => {
        const shippingAddress = await getOrderShippingAddress(order);
        const cart = await enrichOrderCartItems(order.cart);

        return {
          ...order,
          cart,
          itemCount: getCartItemCount(cart),
          paymentStatus: order.paymentStatus || "Paid",
          deliveryStatus: order.deliveryStatus || "Ordered",
          trackingSteps: getTrackingSteps(order.deliveryStatus),
          shippingAddress,
        };
      })
    );

    return res.status(200).json({
      success: true,
      stats: {
        totalOrders: ordersWithAddress.length,
        processingOrders: ordersWithAddress.filter(
          (order) => order.deliveryStatus !== "Delivered"
        ).length,
        completedOrders: ordersWithAddress.filter(
          (order) => order.deliveryStatus === "Delivered"
        ).length,
      },
      orders: ordersWithAddress,
    });
  } catch (error) {
    return next(error);
  }
};

// get one logged-in user's order
export const getUserOrder = async (req: any, res: Response, next: NextFunction) => {
  try {
    if (req.role !== "user" || !req.user?.id) {
      return res.status(403).json({
        success: false,
        message: "Only users can view this order.",
      });
    }

    const orderId = req.params.orderId;

    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: "Order ID is required.",
      });
    }

    const order = await prisma.orders.findFirst({
      where: {
        userId: req.user.id,
        OR: getOrderLookupConditions(orderId),
      },
      include: {
        shop: {
          select: {
            id: true,
            name: true,
            address: true,
            category: true,
            avatar: true,
            coverBanner: true,
            sellers: {
              select: {
                id: true,
                name: true,
                email: true,
                phone_number: true,
              },
            },
          },
        },
      },
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found.",
      });
    }

    const cart = await enrichOrderCartItems(order.cart);
    const shippingAddress = await getOrderShippingAddress(order);

    return res.status(200).json({
      success: true,
      order: {
        ...order,
        cart,
        itemCount: getCartItemCount(cart),
        paymentStatus: order.paymentStatus || "Paid",
        deliveryStatus: order.deliveryStatus || "Ordered",
        trackingSteps: getTrackingSteps(order.deliveryStatus),
        shippingAddress,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const getAdminOrders = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    const orders = await prisma.orders.findMany({
      take: 100,
      include: {
        shop: {
          select: {
            id: true,
            name: true,
          },
        },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
      orderBy: {
        createdAt: "desc",
      },
    });
    const adminOrders = orders
      .map(mapOrderToAdminOrder)
      .filter((order) => matchesAdminOrderSearch(order, search));

    return res.status(200).json({
      success: true,
      orders: adminOrders,
    });
  } catch (error) {
    return next(error);
  }
};

export const getAdminPayments = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 10);
    const orders = await prisma.orders.findMany({
      take: 500,
      include: {
        shop: {
          select: {
            id: true,
            name: true,
          },
        },
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
      orderBy: {
        createdAt: "desc",
      },
    });
    const payments = orders
      .map(mapOrderToAdminPayment)
      .filter((payment) => matchesAdminPaymentSearch(payment, search));

    return res.status(200).json({
      success: true,
      ...paginateAdminPayments(payments, page, limit),
      summary: getAdminPaymentSummary(payments),
    });
  } catch (error) {
    return next(error);
  }
};

// get sellers orders
export const getSellerOrders = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const seller = req.seller ?? (req.role === "seller" ? req.user : undefined);

    if (!seller?.id) {
      return res.status(403).json({
        success: false,
        message: "Only sellers can view shop orders.",
      });
    }

    const shop = await prisma.shops.findUnique({
      where: {
        sellerId: seller.id,
      },
    });

    if (!shop) {
      return res.status(404).json({
        success: false,
        message: "Shop not found for this seller.",
      });
    }

    // fetch all orders for this shop
    const orders = await prisma.orders.findMany({
      where: {
        shopId: shop.id,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            avatar: true,
          },
        },
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    return res.status(200).json({
      success: true,
      orders,
    });
  } catch (error) {
    return next(error);
  }
};

// get seller payments
export const getSellerPayments = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const seller = req.seller ?? (req.role === "seller" ? req.user : undefined);

    if (!seller?.id) {
      return res.status(403).json({
        success: false,
        message: "Only sellers can view shop payments.",
      });
    }

    const shop = await prisma.shops.findUnique({
      where: {
        sellerId: seller.id,
      },
    });

    if (!shop) {
      return res.status(404).json({
        success: false,
        message: "Shop not found for this seller.",
      });
    }

    const orders = await prisma.orders.findMany({
      where: {
        shopId: shop.id,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            avatar: true,
          },
        },
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    return res.status(200).json({
      success: true,
      payments: orders.map(mapOrderToSellerPayment),
    });
  } catch (error) {
    return next(error);
  }
};

// get seller order details
export const getSellerOrder = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const seller = req.seller ?? (req.role === "seller" ? req.user : undefined);
    const orderId = req.params.orderId;

    if (!seller?.id) {
      return res.status(403).json({
        success: false,
        message: "Only sellers can view shop orders.",
      });
    }

    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: "Order ID is required.",
      });
    }

    const shop = await prisma.shops.findUnique({
      where: {
        sellerId: seller.id,
      },
    });

    if (!shop) {
      return res.status(404).json({
        success: false,
        message: "Shop not found for this seller.",
      });
    }

    const order = await prisma.orders.findFirst({
      where: {
        shopId: shop.id,
        OR: getOrderLookupConditions(orderId),
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            avatar: true,
          },
        },
        shop: {
          select: {
            id: true,
            name: true,
            address: true,
            category: true,
          },
        },
      },
    });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found.",
      });
    }

    const shippingAddress = await getOrderShippingAddress(order);

    return res.status(200).json({
      success: true,
      order: {
        ...order,
        paymentStatus: order.paymentStatus || "Paid",
        deliveryStatus: order.deliveryStatus || "Ordered",
        shippingAddress,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// update seller order delivery status
export const updateSellerOrderDeliveryStatus = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const seller = req.seller ?? (req.role === "seller" ? req.user : undefined);
    const orderId = req.params.orderId;
    const deliveryStatus = req.body?.deliveryStatus || req.body?.status;

    if (!seller?.id) {
      return res.status(403).json({
        success: false,
        message: "Only sellers can update shop orders.",
      });
    }

    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: "Order ID is required.",
      });
    }

    if (!DELIVERY_STATUSES.includes(deliveryStatus as typeof DELIVERY_STATUSES[number])) {
      return res.status(400).json({
        success: false,
        message: "Invalid delivery status.",
        allowedStatuses: DELIVERY_STATUSES,
      });
    }

    const shop = await prisma.shops.findUnique({
      where: {
        sellerId: seller.id,
      },
    });

    if (!shop) {
      return res.status(404).json({
        success: false,
        message: "Shop not found for this seller.",
      });
    }

    const existingOrder = await prisma.orders.findFirst({
      where: {
        shopId: shop.id,
        OR: getOrderLookupConditions(orderId),
      },
      select: {
        id: true,
        deliveryStatus: true,
        paymentStatus: true,
        userId: true,
      },
    });

    if (!existingOrder) {
      return res.status(404).json({
        success: false,
        message: "Order not found.",
      });
    }
    if (!canTransitionDelivery(existingOrder.deliveryStatus, deliveryStatus)) {
      return res.status(409).json({
        success: false,
        code: "INVALID_ORDER_STATE_TRANSITION",
        message: `Cannot transition order from ${existingOrder.deliveryStatus} to ${deliveryStatus}.`,
      });
    }

    const order = await prisma.$transaction(async (tx) => {
      const updatedOrder = await tx.orders.update({
        where: { id: existingOrder.id },
        data: { deliveryStatus },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              avatar: true,
            },
          },
          shop: {
            select: {
              id: true,
              name: true,
              address: true,
              category: true,
            },
          },
        },
      });
      await recordDomainEvent(tx, {
        eventType: "order.status_changed",
        aggregateType: "order",
        aggregateId: updatedOrder.id,
        payload: {
          orderId: updatedOrder.id,
          userId: existingOrder.userId,
          fromStatus: existingOrder.deliveryStatus,
          toStatus: deliveryStatus,
          actorId: seller.id,
          actorRole: "seller",
          statusKind: "delivery",
        },
      });

      // Handle ledger entry status transitions based on delivery status
      if (deliveryStatus === "Delivered") {
        // Promote PENDING ledger entries to AVAILABLE for this order
        await tx.seller_ledger_entries.updateMany({
          where: {
            orderId: updatedOrder.id,
            status: "PENDING",
          },
          data: {
            status: "AVAILABLE",
            description: { set: `Order ${updatedOrder.id} - Delivered, funds now available for payout` },
          },
        });
      } else if (deliveryStatus === "Cancelled" || deliveryStatus === "Refunded") {
        // Create REVERSED entries to offset the original ORDER_CREDIT
        const existingEntries = await tx.seller_ledger_entries.findMany({
          where: { orderId: updatedOrder.id },
        });

        for (const entry of existingEntries) {
          if (entry.entryType === "ORDER_CREDIT" && entry.status !== "REVERSED") {
            // Create a REVERSED entry to cancel out the credit
            await tx.seller_ledger_entries.create({
              data: {
                shopId: entry.shopId,
                sellerId: entry.sellerId,
                orderId: entry.orderId,
                entryType: "REFUND_DEBIT",
                grossAmount: 0,
                platformFee: 0,
                netAmount: -entry.netAmount,
                currency: entry.currency,
                status: "REVERSED",
                description: `Order ${updatedOrder.id} - Refund/reversal for ${deliveryStatus.toLowerCase()}`,
              },
            });
            // Mark original as REVERSED
            await tx.seller_ledger_entries.update({
              where: { id: entry.id },
              data: { status: "REVERSED" },
            });
          }
        }
      }

      return updatedOrder;
    });

    const shippingAddress = await getOrderShippingAddress(order);

    return res.status(200).json({
      success: true,
      message: "Delivery status updated successfully.",
      order: {
        ...order,
        paymentStatus: order.paymentStatus || "Paid",
        deliveryStatus: order.deliveryStatus || "Ordered",
        shippingAddress,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// verify coupon code
export const verifyCouponCode = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const { couponCode, cart } = req.body;

    if (!couponCode || !cart || cart.length === 0) {
      return next(
        new ValidationError("Coupon code and cart are required!")
      );
    }

    // Fetch the discount code
    const discount = await prisma.discount_codes.findUnique({
      where: {
        discountCode: couponCode,
      },
    });

    if (!discount) {
      return next(new ValidationError("Coupon code isn't valid!"));
    }

    // Find matching product that includes this discount code
    const matchingProduct = cart.find(
      (item: any) =>
        item.discount_codes?.some((d: any) => d === discount.id)
    );

    if (!matchingProduct) {
      return res.status(200).json({
        valid: false,
        discount: 0,
        discountAmount: 0,
        message: "No matching product found in cart for this coupon",
      });
    }

    let discountAmount = 0;
    const price =
      matchingProduct.sale_price * matchingProduct.quantity;

    if (discount.discountType === "percentage") {
      discountAmount =
        (price * discount.discountValue) / 100;
    } else if (discount.discountType === "flat") {
      discountAmount = discount.discountValue;
    }

    // Prevent discount from being greater than total price
    discountAmount = Math.min(discountAmount, price);

    res.status(200).json({
      valid: true,
      discount: discount.discountValue,
      discountAmount: discountAmount.toFixed(2),
      discountedProductId: matchingProduct.id,
      discountType: discount.discountType,
      message: "Discount applied to 1 eligible product",
    });
  } catch (error) {
    next(error);
  }
};

export const changeUserPassword = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const userId = (req as any).user?.id;

    if (!userId) {
      return next(new ValidationError("User not authenticated."));
    }
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return next(
        new ValidationError("Current password and new password are required!")
      );
    }

    if (String(newPassword).length < 6) {
      return next(
        new ValidationError("New password must be at least 6 characters long!")
      );
    }

    const user = await prisma.users.findUnique({
      where: { id: userId },
    });

    if (!user?.password) {
      return next(new ValidationError("User account was not found!"));
    }

    const isCurrentPasswordValid = await bcrypt.compare(
      currentPassword,
      user.password
    );

    if (!isCurrentPasswordValid) {
      return next(new ValidationError("Current password is incorrect!"));
    }

    const isSamePassword = await bcrypt.compare(newPassword, user.password);

    if (isSamePassword) {
      return next(
        new ValidationError(
          "New password cannot be the same as the current password!"
        )
      );
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    await prisma.users.update({
      where: { id: userId },
      data: { password: hashedPassword },
    });

    return res.status(200).json({
      success: true,
      message: "Password changed successfully!",
    });
  } catch (error) {
    return next(error);
  }
};
