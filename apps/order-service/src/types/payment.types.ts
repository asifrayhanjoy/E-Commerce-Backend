export type PaymentMethod =
  | "STRIPE_CARD"
  | "STRIPE"
  | "BKASH"
  | "NAGAD"
  | "BANK_TRANSFER";
export type PaymentStatus =
  | "INITIATED"
  | "DEMO_BLOCKED"
  | "PENDING_VERIFICATION"
  | "PENDING"
  | "UNDER_REVIEW"
  | "PAID"
  | "FAILED"
  | "REFUNDED"
  | "Paid";

export type PayoutMethod = "STRIPE" | "BKASH" | "NAGAD" | "BANK_TRANSFER";
export type PayoutStatus = "PENDING" | "APPROVED" | "PAID" | "REJECTED";

export type PaymentCartItem = {
  id: string;
  quantity: number;
  selectedOptions?: Record<string, unknown>;
};

export type AuthoritativeTotals = {
  subtotalAmount: number;
  discountAmount: number;
  platformFeeAmount: number;
  sellerNetAmount: number;
  totalAmount: number;
};
