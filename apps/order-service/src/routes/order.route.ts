import express, { Router } from "express";
import { changeUserPassword, confirmPaymentSession, createPaymentIntent, createPaymentSession, getAdminOrders, getAdminPayments, getSellerOrder, getSellerOrders, getSellerPayments, getUserOrder, getUserOrders, updateSellerOrderDeliveryStatus, verifyCouponCode, verifyingPaymentSession } from "../controllers/order.controller";
import isAuthenticated from "../middleware/isAuthenticated";
import isCustomer from "../middleware/isCustomer";
import isSeller from "../middleware/isSeller";
import isAdmin from "../middleware/isAdmin";
import { paymentRateLimit } from "../middleware/paymentRateLimit";
import {
  executePayment,
  addCustomerDemoCard,
  deleteCustomerDemoCard,
  getCustomerDemoCards,
  getAdminPaymentAttempts,
  getAdminPaymentAuditLogs,
  createBkashCheckout,
  createNagadCheckout,
  prepareCheckout,
  createSellerPayoutRequest,
  createStripeSession,
  addSellerPayoutMethod,
  deleteSellerPayoutMethod,
  getSellerPayoutMethods,
  executeBkashPayment,
  getAdminPaymentOverview,
  getAdminPayoutRequests,
  getAdminPaymentSettings,
  getPaymentMethods,
  getSellerEarningsSummary,
  getSellerPayoutSettings,
  submitBankTransfer,
  submitBkashManual,
  submitNagadManual,
  updateAdminPaymentSettings,
  updateAdminPayoutRequest,
  updateSellerPayoutSettings,
  verifyAdminPayment,
  verifyNagadPayment,
} from "../controllers/payment.controller";
import idempotency from "../middleware/idempotency";
import { orderRiskScoringGuard } from "../middleware/orderRisk";

const router: Router = express.Router();

router.post("/create-payment-intent", isAuthenticated, isCustomer, paymentRateLimit("legacy-intent", 3), createPaymentIntent );
router.post("/create-payment-session", isAuthenticated, isCustomer, paymentRateLimit("legacy-session", 8), createPaymentSession );
router.post("/confirm-payment-session", isAuthenticated, isCustomer, paymentRateLimit("legacy-confirm", 5), confirmPaymentSession );
router.get("/my-orders", isAuthenticated, getUserOrders );
router.get("/my-orders/:orderId", isAuthenticated, getUserOrder );
router.get("/verifying-payment-session", isAuthenticated, isCustomer, verifyingPaymentSession );
router.get("/get-Seller-Orders", isAuthenticated, getSellerOrders );
router.get("/get-Seller-Payments", isAuthenticated, getSellerPayments );
router.get("/get-Seller-Order/:orderId", isAuthenticated, getSellerOrder );
router.patch("/get-Seller-Order/:orderId/delivery-status", isAuthenticated, updateSellerOrderDeliveryStatus );
router.put("/verify-coupon", isAuthenticated, verifyCouponCode)
router.put("/change-password", isAuthenticated, changeUserPassword)

router.get("/payments/methods", isAuthenticated, isCustomer, getPaymentMethods);
router.post("/payments/prepare-checkout", isAuthenticated, isCustomer, paymentRateLimit("prepare", 8), idempotency(), orderRiskScoringGuard(), prepareCheckout);
router.post("/payments/execute", isAuthenticated, isCustomer, paymentRateLimit("execute", 5), idempotency(), orderRiskScoringGuard(), executePayment);
router.get("/payments/cards", isAuthenticated, isCustomer, getCustomerDemoCards);
router.post("/payments/cards", isAuthenticated, isCustomer, paymentRateLimit("card-add", 5), addCustomerDemoCard);
router.delete("/payments/cards/:cardId", isAuthenticated, isCustomer, paymentRateLimit("card-remove", 5), deleteCustomerDemoCard);
router.post("/payments/stripe/create-session", isAuthenticated, isCustomer, paymentRateLimit("legacy-stripe", 3), createStripeSession);
router.post("/payments/bkash/create", isAuthenticated, isCustomer, paymentRateLimit("legacy-wallet", 8), createBkashCheckout);
router.post("/payments/bkash/execute", isAuthenticated, isCustomer, paymentRateLimit("legacy-wallet", 5), executeBkashPayment);
router.post("/payments/bkash/submit-manual", isAuthenticated, isCustomer, paymentRateLimit("legacy-wallet", 5), submitBkashManual);
router.post("/payments/nagad/create", isAuthenticated, isCustomer, paymentRateLimit("legacy-wallet", 8), createNagadCheckout);
router.post("/payments/nagad/verify", isAuthenticated, isCustomer, paymentRateLimit("legacy-wallet", 5), verifyNagadPayment);
router.post("/payments/nagad/submit-manual", isAuthenticated, isCustomer, paymentRateLimit("legacy-wallet", 5), submitNagadManual);
router.post("/payments/bank-transfer/submit", isAuthenticated, isCustomer, paymentRateLimit("legacy-bank", 5), submitBankTransfer);

router.get("/seller/payout-settings", isAuthenticated, isSeller, getSellerPayoutSettings);
router.put("/seller/payout-settings", isAuthenticated, isSeller, updateSellerPayoutSettings);
router.get("/seller/payout-methods", isAuthenticated, isSeller, getSellerPayoutMethods);
router.post("/seller/payout-methods", isAuthenticated, isSeller, paymentRateLimit("seller-payout-method", 5), addSellerPayoutMethod);
router.delete("/seller/payout-methods/:methodId", isAuthenticated, isSeller, paymentRateLimit("seller-payout-method", 5), deleteSellerPayoutMethod);
router.get("/seller/earnings-summary", isAuthenticated, isSeller, getSellerEarningsSummary);
router.post("/seller/payout-requests", isAuthenticated, isSeller, paymentRateLimit("seller-payout", 3), createSellerPayoutRequest);

router.get("/admin/payments/overview", isAdmin, getAdminPaymentOverview);
router.get("/admin/payments/attempts", isAdmin, getAdminPaymentAttempts);
router.get("/admin/payments/audit-logs", isAdmin, getAdminPaymentAuditLogs);
router.patch("/admin/orders/:orderId/verify-payment", isAdmin, verifyAdminPayment);
router.get("/admin/payout-requests", isAdmin, getAdminPayoutRequests);
router.patch("/admin/payout-requests/:requestId", isAdmin, updateAdminPayoutRequest);
router.get("/admin/payment-settings", isAdmin, getAdminPaymentSettings);
router.put("/admin/payment-settings", isAdmin, updateAdminPaymentSettings);

router.get("/admin/orders", isAdmin, getAdminOrders);
router.get("/admin/payments", isAdmin, getAdminPayments);


export default router;
