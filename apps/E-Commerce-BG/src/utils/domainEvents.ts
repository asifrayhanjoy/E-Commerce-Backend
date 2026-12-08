import type { Prisma, PrismaClient } from "@prisma/client";

export type DomainEventRecord = {
  id: string;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: Prisma.JsonValue;
  status: "PENDING" | "PROCESSING" | "COMPLETED" | "DEAD_LETTER";
  attempts: number;
  maxAttempts: number;
  nextRetryAt: Date;
  lastError: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type DomainEventInput = {
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: Prisma.InputJsonValue;
  maxAttempts?: number;
};

type DomainEventWriter = Pick<PrismaClient, "domain_events">;
export type DomainEventHandler = (event: DomainEventRecord) => Promise<void>;

export const recordDomainEvent = (
  client: DomainEventWriter,
  input: DomainEventInput
) =>
  client.domain_events.create({
    data: {
      ...input,
      maxAttempts: input.maxAttempts ?? 8,
    },
  });

export const processPendingDomainEvents = async (
  prisma: PrismaClient,
  handlers: Record<string, DomainEventHandler>,
  batchSize = 25
) => {
  const eventTypes = Object.keys(handlers);
  if (!eventTypes.length) return 0;

  const now = new Date();
  const staleBefore = new Date(now.getTime() - 5 * 60 * 1000);
  const events = await prisma.domain_events.findMany({
    where: {
      eventType: { in: eventTypes },
      OR: [
        { status: "PENDING", nextRetryAt: { lte: now } },
        { status: "PROCESSING", updatedAt: { lte: staleBefore } },
      ],
    },
    orderBy: { createdAt: "asc" },
    take: batchSize,
  });

  let processed = 0;
  for (const event of events) {
    const claimWhere =
      event.status === "PENDING"
        ? {
            id: event.id,
            status: "PENDING" as const,
            nextRetryAt: { lte: now },
          }
        : {
            id: event.id,
            status: "PROCESSING" as const,
            updatedAt: { lte: staleBefore },
          };

    if (event.attempts >= event.maxAttempts) {
      await prisma.domain_events.updateMany({
        where: claimWhere,
        data: {
          status: "DEAD_LETTER",
          lastError: "MaxAttemptsExceeded",
        },
      });
      continue;
    }

    const claim = await prisma.domain_events.updateMany({
      where: claimWhere,
      data: { status: "PROCESSING", attempts: { increment: 1 } },
    });
    if (claim.count !== 1) continue;

    const attempt = event.attempts + 1;
    try {
      await handlers[event.eventType](event);
      await prisma.domain_events.updateMany({
        where: { id: event.id, status: "PROCESSING" },
        data: { status: "COMPLETED", lastError: null },
      });
      processed += 1;
    } catch (error) {
      const errorName =
        error instanceof Error ? error.name.slice(0, 100) : "DispatchError";
      const deadLetter = attempt >= event.maxAttempts;
      const retryDelayMs = Math.min(1000 * 2 ** attempt, 15 * 60 * 1000);

      await prisma.domain_events.updateMany({
        where: { id: event.id, status: "PROCESSING" },
        data: {
          status: deadLetter ? "DEAD_LETTER" : "PENDING",
          nextRetryAt: new Date(Date.now() + retryDelayMs),
          lastError: errorName,
        },
      });
      console.error("Domain event dispatch failed", {
        eventId: event.id,
        eventType: event.eventType,
        attempt,
        errorName,
        deadLetter,
      });
    }
  }

  return processed;
};

export const startDomainEventProcessor = (
  prisma: PrismaClient,
  handlers: Record<string, DomainEventHandler>,
  pollIntervalMs = 5000
) => {
  let running = false;
  const process = async () => {
    if (running) return;
    running = true;
    try {
      await processPendingDomainEvents(prisma, handlers);
    } catch (error) {
      console.error("Domain event poll failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
    } finally {
      running = false;
    }
  };

  void process();
  const timer = setInterval(() => void process(), pollIntervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
};
