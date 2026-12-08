import { PrismaClient } from "@prisma/client";
import type { DomainEventRecord } from "../../../E-Commerce-BG/src/utils/domainEvents";
import { sendEmail } from "./sendEmail";

export const orderEventPrisma = new PrismaClient();
const prisma = orderEventPrisma;

const getPayload = (event: DomainEventRecord) =>
  event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
    ? (event.payload as Record<string, unknown>)
    : {};

const getString = (payload: Record<string, unknown>, key: string) =>
  typeof payload[key] === "string" ? (payload[key] as string) : "";

const writeActivity = async (
  event: DomainEventRecord,
  input: {
    userId?: string;
    userName?: string;
    userRole: string;
    action: string;
    description: string;
    targetId: string;
    targetName?: string;
    status: string;
  }
) => {
  await prisma.activity_logs.upsert({
    where: { id: event.id },
    create: {
      id: event.id,
      userId: input.userId,
      userName: input.userName,
      userRole: input.userRole,
      action: input.action,
      module: "Reliability",
      description: input.description,
      targetId: input.targetId,
      targetName: input.targetName,
      requestMethod: "ASYNC",
      endpoint: "domain-outbox",
      status: input.status,
    },
    update: {},
  });
};

const handleOrderCreated = async (event: DomainEventRecord) => {
  const order = await prisma.orders.findUnique({
    where: { id: event.aggregateId },
    include: { user: true },
  });
  if (!order) throw new Error("Order aggregate not found");

  await prisma.notifications.upsert({
    where: { id: event.id },
    create: {
      id: event.id,
      title: "📦 Platform Order Alert",
      message: `A new order was placed by ${order.user.name}.`,
      creatorId: order.userId,
      receiverId: "admin",
      redirect_link: `${process.env.ADMIN_FRONTEND_URL || "http://localhost:6003"}/dashboard/orders`,
    },
    update: {},
  });

  await writeActivity(event, {
    userId: order.userId,
    userName: order.user.name,
    userRole: "User",
    action: "Order Created",
    description: "An order was created and queued for asynchronous follow-up.",
    targetId: order.id,
    targetName: "Order",
    status: "Completed",
  });

  await sendEmail(
    order.user.email,
    "🛍 Your Eshop Order Confirmation",
    "order-confirmation",
    {
      name: order.user.name,
      cart: order.cart,
      totalAmount: order.totalAmount,
      trackingUrl: `${process.env.FRONTEND_URL || "https://eshop.com"}/order/${order.paymentSessionId || order.id}`,
    }
  );
};

const handleCheckoutAttempted = async (event: DomainEventRecord) => {
  const payload = getPayload(event);
  const userId = getString(payload, "userId");
  const user = userId
    ? await prisma.users.findUnique({
        where: { id: userId },
        select: { name: true },
      })
    : null;

  await writeActivity(event, {
    userId: userId || undefined,
    userName: user?.name,
    userRole: "User",
    action: "Checkout Attempted",
    description: "A checkout preparation request reached the session-creation stage.",
    targetId: event.aggregateId,
    targetName: "Checkout",
    status: "Attempted",
  });
};

const handleOrderStatusChanged = async (event: DomainEventRecord) => {
  const payload = getPayload(event);
  const userId = getString(payload, "userId");
  const fromStatus = getString(payload, "fromStatus");
  const toStatus = getString(payload, "toStatus");
  const orderId = getString(payload, "orderId") || event.aggregateId;

  if (!toStatus) throw new Error("Order status event is incomplete");

  if (userId) {
    await prisma.notifications.upsert({
      where: { id: event.id },
      create: {
        id: event.id,
        title: "Order status updated",
        message: fromStatus
          ? `Your order status changed from ${fromStatus} to ${toStatus}.`
          : `Your order status is now ${toStatus}.`,
        creatorId: getString(payload, "actorId") || "system",
        receiverId: userId,
        redirect_link: `${process.env.FRONTEND_URL || "http://localhost:6001"}/order/${orderId}`,
      },
      update: {},
    });
  }

  await writeActivity(event, {
    userId: getString(payload, "actorId") || undefined,
    userRole: getString(payload, "actorRole") || "System",
    action: "Order Status Changed",
    description: fromStatus
      ? `Order status changed from ${fromStatus} to ${toStatus}.`
      : `Order status changed to ${toStatus}.`,
    targetId: orderId,
    targetName: "Order",
    status: "Completed",
  });
};

export const orderDomainEventHandlers = {
  "order.created": handleOrderCreated,
  "order.status_changed": handleOrderStatusChanged,
  "checkout.attempted": handleCheckoutAttempted,
};

