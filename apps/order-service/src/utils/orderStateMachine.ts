export type OrderPaymentState =
  | "PENDING"
  | "UNDER_REVIEW"
  | "PAID"
  | "FAILED"
  | "DEMO_BLOCKED";

export type OrderDeliveryState =
  | "Ordered"
  | "Packed"
  | "Shipped"
  | "Out for Delivery"
  | "Delivered";

const paymentTransitions: Record<string, readonly string[]> = {
  PENDING: ["PAID", "UNDER_REVIEW", "FAILED", "DEMO_BLOCKED"],
  INITIATED: ["PENDING", "UNDER_REVIEW", "PAID", "FAILED", "DEMO_BLOCKED"],
  UNDER_REVIEW: ["CONFIRMED", "PAID", "FAILED"],
  CONFIRMED: ["PACKED", "FAILED"],
  PACKED: ["SHIPPED", "FAILED"],
  SHIPPED: ["DELIVERED"],
  PAID: ["CONFIRMED", "PACKED", "SHIPPED", "DELIVERED"],
};

const deliveryTransitions: Record<OrderDeliveryState, readonly OrderDeliveryState[]> = {
  Ordered: ["Packed"],
  Packed: ["Shipped"],
  Shipped: ["Out for Delivery", "Delivered"],
  "Out for Delivery": ["Delivered"],
  Delivered: [],
};

export const canTransitionPayment = (from: string, to: string) =>
  (paymentTransitions[from] || []).includes(to) || from === to;

export const canTransitionDelivery = (from: string, to: string) =>
  from === to ||
  deliveryTransitions[from as OrderDeliveryState]?.includes(to as OrderDeliveryState);
