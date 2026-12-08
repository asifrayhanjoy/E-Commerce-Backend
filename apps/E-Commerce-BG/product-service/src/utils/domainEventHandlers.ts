import { PrismaClient } from "@prisma/client";
import type { DomainEventRecord } from "../../../src/utils/domainEvents";
import { invalidateCatalogCache } from "../utils/catalogCache";

export const productEventPrisma = new PrismaClient();
const prisma = productEventPrisma;

const getPayload = (event: DomainEventRecord) =>
  event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
    ? (event.payload as Record<string, unknown>)
    : {};

const getString = (payload: Record<string, unknown>, key: string) =>
  typeof payload[key] === "string" ? (payload[key] as string) : "";

const handleProductReviewEvent = async (event: DomainEventRecord) => {
  const payload = getPayload(event);
  const sellerId = getString(payload, "sellerId");
  const userId = getString(payload, "userId");
  const productTitle = getString(payload, "productTitle") || "a product";
  const action = event.eventType.endsWith("created")
    ? "submitted"
    : event.eventType.endsWith("deleted")
      ? "removed"
      : "updated";

  if (sellerId) {
    await prisma.notifications.upsert({
      where: { id: event.id },
      create: {
        id: event.id,
        title: action === "submitted" ? "New product review" : "Product review updated",
        message: `A customer ${action} a review for ${productTitle}.`,
        creatorId: userId || "system",
        receiverId: sellerId,
        redirect_link: `${process.env.SELLER_FRONTEND_URL || "http://localhost:6002"}/dashboard/products`,
      },
      update: {},
    });
  }

  await prisma.activity_logs.upsert({
    where: { id: event.id },
    create: {
      id: event.id,
      userId: userId || undefined,
      userRole: "User",
      action: event.eventType,
      module: "Reviews",
      description: `A product review event was recorded for ${productTitle}.`,
      targetId: event.aggregateId,
      targetName: productTitle,
      requestMethod: "ASYNC",
      endpoint: "domain-outbox",
      status: "Completed",
    },
    update: {},
  });
  invalidateCatalogCache();
};

export const productDomainEventHandlers = {
  "product.review.created": handleProductReviewEvent,
  "product.review.updated": handleProductReviewEvent,
  "product.review.deleted": handleProductReviewEvent,
};

