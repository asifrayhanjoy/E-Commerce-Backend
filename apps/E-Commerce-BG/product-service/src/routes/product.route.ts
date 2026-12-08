import { Router } from "express";
import { getCategories, createDiscountCodes, getDiscountCodes, deleteDiscountCode, uploadProductImage, deleteProductImage, createProduct, updateProduct, createEvent, getShopProducts, getShopEvents, restoreProduct, deleteProduct, getStripeAccount, getAllProducts, getPublicEvents, getHomeProducts, getFilteredProducts, getFilteredShops, searchProducts, getProductDetails, getProductTracking, trackProductView, trackProductWishlist, trackProductCart, topShops, followShop, unfollowShop, getProductReviews, createProductReview, updateProductReview, deleteProductReview } from "../controller/product.controller";
import isAuthenticated from "../../../src/utils/middleware/isAuthenticated";
import { actorAndIpRateLimit } from "../../../src/utils/actorRateLimit";

const router = Router();
const reviewWriteRateLimit = actorAndIpRateLimit({
  scope: "product-review-write",
  windowMs: 15 * 60 * 1000,
  maxPerAccount: 8,
  maxPerIp: 40,
});

router.get("/get-categories", getCategories);
router.post("/create-discount-code", isAuthenticated, createDiscountCodes );
router.get( "/get-discount-codes", isAuthenticated, getDiscountCodes );
router.delete( "/delete-discount-code/:id", isAuthenticated, deleteDiscountCode );
router.post( "/upload-product-image", isAuthenticated, uploadProductImage);
router.delete( "/delete-product-image", isAuthenticated, deleteProductImage);
router.post( "/create-product", isAuthenticated, createProduct);
router.patch("/update-product/:productId", isAuthenticated, updateProduct);
router.post( "/create-event", isAuthenticated, createEvent);
router.get("/get-shop-products", isAuthenticated, getShopProducts);
router.get("/get-shop-events", isAuthenticated, getShopEvents);
router.delete("/delete-product/:productId", isAuthenticated, deleteProduct);
router.put("/restore-product/:productId", isAuthenticated, restoreProduct);
router.get("/get-stripe-account", isAuthenticated, getStripeAccount);
router.get("/get-all-products", getAllProducts);
router.get("/get-public-events", getPublicEvents);
router.get("/get-home-products", getHomeProducts);
router.get("/get-filtered-products", getFilteredProducts);
router.get("/get-filtered-shops", getFilteredShops);
router.patch("/follow-shop/:shopId", isAuthenticated, followShop);
router.put("/follow-shop/:shopId", isAuthenticated, followShop);
router.post("/follow-shop/:shopId", isAuthenticated, followShop);
router.patch("/unfollow-shop/:shopId", isAuthenticated, unfollowShop);
router.put("/unfollow-shop/:shopId", isAuthenticated, unfollowShop);
router.post("/unfollow-shop/:shopId", isAuthenticated, unfollowShop);
router.delete("/follow-shop/:shopId", isAuthenticated, unfollowShop);
router.get("/search-products", searchProducts);
router.get("/product-details", getProductDetails);
router.get("/:productId/reviews", getProductReviews);
router.post("/:productId/reviews", isAuthenticated, reviewWriteRateLimit, createProductReview);
router.patch("/reviews/:reviewId", isAuthenticated, reviewWriteRateLimit, updateProductReview);
router.delete("/reviews/:reviewId", isAuthenticated, reviewWriteRateLimit, deleteProductReview);
router.get("/:productId/tracking", getProductTracking);
router.post("/:productId/track-view", trackProductView);
router.post("/:productId/track-wishlist", trackProductWishlist);
router.post("/:productId/track-cart", trackProductCart);
router.post("/top/shops", topShops);

export default router;
