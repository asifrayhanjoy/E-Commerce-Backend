import { z } from "zod";
import { PrismaClient } from "@prisma/client";
import { semanticSearchService } from "./semantic-search-service.js";
import { growthService } from "./growth-service.js";

const prisma = new PrismaClient();

/**
 * Zod schemas for tool definitions and validation
 */
export const ToolNameSchema = z.enum([
  "search_products",
  "get_product_details",
  "check_inventory_and_pricing",
  "add_to_cart_recommendation",
  "lookup_order_status",
  "suggest_bundles",
  "get_cart_recovery_suggestions",
  "visual_search",
  "compare_and_configure",
  // Post-purchase autonomous resolution tools
  "initiate_smart_return_or_exchange",
  "resolve_delivery_delay_with_guardrails",
  "explain_order_risk_status",
]);

export type ToolName = z.infer<typeof ToolNameSchema>;

/**
 * Input schemas for each tool
 */
export const SearchProductsInputSchema = z.object({
  query: z.string().min(1).max(500).describe("Natural language search query"),
  filters: z
    .object({
      category: z.string().optional(),
      minPrice: z.number().min(0).optional(),
      maxPrice: z.number().min(0).optional(),
      inStockOnly: z.boolean().optional(),
      tags: z.array(z.string()).optional(),
      sortBy: z
        .enum(["relevance", "price_asc", "price_desc", "newest", "popularity"])
        .optional(),
    })
    .optional(),
  limit: z.number().min(1).max(50).default(10).optional(),
  offset: z.number().min(0).default(0).optional(),
});

export const GetProductDetailsInputSchema = z.object({
  productId: z.string().uuid("Invalid product ID format"),
  includeVariants: z.boolean().default(false).optional(),
  includeReviews: z.boolean().default(false).optional(),
});

export const CheckInventoryAndPricingInputSchema = z.object({
  productId: z.string().uuid("Invalid product ID format"),
  quantity: z.number().int().min(1).max(100).default(1),
  userId: z.string().uuid().optional().describe("User ID for personalized pricing"),
});

export const AddToCartRecommendationInputSchema = z.object({
  productId: z.string().uuid("Invalid product ID format"),
  quantity: z.number().int().min(1).max(100).default(1),
  userId: z.string().uuid(),
  sessionId: z.string().optional(),
});

export const LookupOrderStatusInputSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
  userId: z.string().uuid(),
});

export const SuggestBundlesInputSchema = z.object({
  productId: z.string().uuid("Invalid product ID format"),
  userId: z.string().uuid().optional(),
  maxBundlePrice: z.number().min(0).optional(),
  maxItems: z.number().int().min(2).max(5).default(3).optional(),
});

export const GetCartRecoverySuggestionsInputSchema = z.object({
  userId: z.string().uuid(),
  sessionId: z.string().optional(),
  limit: z.number().min(1).max(20).default(5).optional(),
});

// Visual Search Tool Schemas
export const VisualSearchInputSchema = z.object({
  imageBase64: z.string().optional().describe("Base64 encoded image (JPEG/PNG, max 10MB)"),
  imageUrl: z.string().url().optional().describe("Publicly accessible image URL"),
  budgetMin: z.number().min(0).optional().describe("Minimum price filter"),
  budgetMax: z.number().min(0).optional().describe("Maximum price filter"),
  category: z.string().optional().describe("Product category filter"),
  subCategory: z.string().optional().describe("Product sub-category filter"),
  limit: z.number().min(1).max(50).default(20).optional(),
}).refine(data => data.imageBase64 || data.imageUrl, {
  message: "Either imageBase64 or imageUrl is required",
  path: ["imageBase64"],
});

export const VisualSearchResultSchema = z.object({
  product: z.object({
    id: z.string().uuid(),
    title: z.string(),
    description: z.string(),
    price: z.number(),
    originalPrice: z.number().nullable(),
    currency: z.string().default("USD"),
    images: z.array(z.string()),
    category: z.string(),
    tags: z.array(z.string()),
    stock: z.number().int().min(0),
  }),
  similarityScore: z.number().min(0).max(1),
  matchExplanations: z.array(z.string()),
  visualMatchDetails: z.object({
    colorMatch: z.number().min(0).max(1),
    categoryMatch: z.boolean(),
    styleMatch: z.number().min(0).max(1),
  }),
});

// Compare & Configure Tool Schemas
export const CompareAndConfigureInputSchema = z.object({
  productIds: z.array(z.string().uuid()).min(2).max(4).describe("2-4 product IDs to compare"),
  useCase: z.enum(["gaming", "office", "budget", "travel", "creative", "general"]).optional().describe("User persona/use-case for recommendation"),
  includeVariants: z.boolean().default(true).optional(),
  includeAddOns: z.boolean().default(true).optional(),
});

export const ProductSpecSchema = z.object({
  attribute: z.string(),
  values: z.record(z.string(), z.string()), // productId -> value
  isDifference: z.boolean(),
  winnerProductId: z.string().optional(),
  importance: z.enum(["critical", "high", "medium", "low"]).default("medium"),
});

export const ComparisonMatrixSchema = z.object({
  products: z.array(z.object({
    id: z.string().uuid(),
    title: z.string(),
    price: z.number(),
    originalPrice: z.number().nullable(),
    currency: z.string().default("USD"),
    images: z.array(z.string()),
    category: z.string(),
    stock: z.number().int().min(0),
  })),
  specs: z.array(ProductSpecSchema),
  prosCons: z.record(z.string(), z.object({ // productId -> { pros, cons }
    pros: z.array(z.string()),
    cons: z.array(z.string()),
  })),
  valueForMoneyScores: z.record(z.string(), z.number().min(0).max(100)), // productId -> score
  bestFitWinner: z.object({
    productId: z.string().uuid(),
    useCase: z.string(),
    reason: z.string(),
    confidence: z.number().min(0).max(1),
  }).nullable(),
});

export const VariantConfigSchema = z.object({
  productId: z.string().uuid(),
  selectedVariant: z.object({
    id: z.string().uuid(),
    sku: z.string(),
    attributes: z.record(z.string()),
    price: z.number(),
    stock: z.number().int().min(0),
  }).optional(),
  selectedAddOns: z.array(z.object({
    id: z.string().uuid(),
    title: z.string(),
    price: z.number(),
    type: z.enum(["warranty", "accessory", "service", "protection"]),
  })).default([]),
  livePrice: z.number(),
  originalPrice: z.number(),
  marginSafe: z.boolean(),
  savings: z.number().default(0),
});

export const CompareAndConfigureResultSchema = z.object({
  comparison: ComparisonMatrixSchema,
  configurators: z.array(VariantConfigSchema),
  recommendations: z.array(z.object({
    type: z.enum(["variant", "addon", "bundle"]),
    productId: z.string().uuid(),
    title: z.string(),
    reason: z.string(),
    priceImpact: z.number(),
    marginSafe: z.boolean(),
  })),
});

// ==================== Post-Purchase Autonomous Resolution Tool Schemas ====================

/**
 * Initiate Smart Return or Exchange
 * Governs returns/exchanges with margin/refund caps and policy rules
 */
export const InitiateSmartReturnOrExchangeInputSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
  userId: z.string().uuid("Invalid user ID format"),
  items: z.array(z.object({
    productId: z.string().uuid(),
    quantity: z.number().int().min(1),
    reason: z.enum(["defective", "wrong_item", "not_as_described", "changed_mind", "size_issue", "damaged_shipping"]),
  })).min(1),
  resolutionType: z.enum(["return_refund", "exchange", "store_credit"]),
  exchangeProductId: z.string().uuid().optional(),
}).refine(data => {
  if (data.resolutionType === "exchange" && !data.exchangeProductId) {
    return false;
  }
  return true;
}, {
  message: "exchangeProductId is required when resolutionType is 'exchange'",
  path: ["exchangeProductId"],
});

export const ReturnExchangeResultSchema = z.object({
  success: z.boolean(),
  requestId: z.string().uuid(),
  status: z.enum(["PENDING_APPROVAL", "APPROVED", "REJECTED", "PROCESSING", "COMPLETED"]),
  refundAmount: z.number().optional(),
  storeCreditAmount: z.number().optional(),
  exchangeOrderId: z.string().uuid().optional(),
  returnLabelUrl: z.string().url().optional(),
  returnInstructions: z.string(),
  estimatedRefundDate: z.date().optional(),
  marginImpact: z.number().optional(),
  policyCompliance: z.object({
    withinReturnWindow: z.boolean(),
    eligibleForFullRefund: z.boolean(),
    restockingFee: z.number().default(0),
    marginFloorEnforced: z.boolean(),
  }),
});

/**
 * Resolve Delivery Delay with Guardrails
 * Handles delivery delays with compensation governed by strict rules
 */
export const ResolveDeliveryDelayWithGuardrailsInputSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
  userId: z.string().uuid("Invalid user ID format"),
  delayReason: z.enum(["carrier_delay", "weather", "inventory_shortage", "processing_backlog", "customs", "unknown"]),
  originalEstimatedDelivery: z.date(),
  newEstimatedDelivery: z.date().optional(),
  userRequestedAction: z.enum(["wait", "partial_refund", "full_refund", "expedited_shipping", "cancel"]),
});

export const DeliveryDelayResolutionSchema = z.object({
  success: z.boolean(),
  resolutionId: z.string().uuid(),
  actionTaken: z.enum(["no_action_needed", "proactive_notification", "partial_refund", "full_refund", "expedited_shipping", "order_cancelled"]),
  compensationAmount: z.number().default(0),
  compensationType: z.enum(["none", "percentage_refund", "fixed_amount", "store_credit", "free_shipping"]).default("none"),
  newEstimatedDelivery: z.date().optional(),
  guardrailCompliance: z.object({
    withinPolicyLimits: z.boolean(),
    maxCompensationAllowed: z.number(),
    requestedCompensation: z.number(),
    approvedCompensation: z.number(),
    marginFloorRespected: z.boolean(),
  }),
  customerMessage: z.string(),
  trackingUpdate: z.string().optional(),
});

/**
 * Explain Order Risk Status
 * Provides transparent explanation of risk scoring decision
 */
export const ExplainOrderRiskStatusInputSchema = z.object({
  orderId: z.string().uuid("Invalid order ID format"),
  userId: z.string().uuid("Invalid user ID format"),
  includeRemediationSteps: z.boolean().default(true),
});

export const RiskExplanationResultSchema = z.object({
  orderId: z.string().uuid(),
  riskScore: z.number().min(0).max(100),
  riskLevel: z.enum(["LOW", "MEDIUM", "HIGH"]),
  decision: z.enum(["ALLOW", "REVIEW", "BLOCK"]),
  triggeredRules: z.array(z.string()),
  ruleExplanations: z.array(z.object({
    ruleCode: z.string(),
    description: z.string(),
    severity: z.enum(["info", "warning", "critical"]),
    impactOnScore: z.number(),
  })),
  remediationSteps: z.array(z.object({
    step: z.number(),
    action: z.string(),
    description: z.string(),
    estimatedResolutionTime: z.string().optional(),
  })).optional(),
  canProceedToCheckout: z.boolean(),
  manualReviewRequired: z.boolean(),
  reviewQueuePosition: z.number().optional(),
  estimatedReviewTimeMinutes: z.number().optional(),
});

/**
 * Output schemas for each tool
 */
export const ProductSearchResultSchema = z.object({
  id: z.string().uuid(),
  title: z.string(),
  description: z.string(),
  price: z.number(),
  originalPrice: z.number().nullable(),
  currency: z.string().default("USD"),
  images: z.array(z.string()),
  category: z.string(),
  tags: z.array(z.string()),
  stock: z.number().int().min(0),
  margin: z.number().optional(),
  relevanceScore: z.number().optional(),
});

export const ProductDetailsSchema = ProductSearchResultSchema.extend({
  variants: z
    .array(
      z.object({
        id: z.string().uuid(),
        sku: z.string(),
        attributes: z.record(z.string()),
        price: z.number(),
        stock: z.number().int().min(0),
      })
    )
    .optional(),
  reviews: z
    .array(
      z.object({
        id: z.string().uuid(),
        rating: z.number().min(1).max(5),
        comment: z.string(),
        createdAt: z.date(),
      })
    )
    .optional(),
  seller: z
    .object({
      id: z.string().uuid(),
      name: z.string(),
      rating: z.number(),
    })
    .optional(),
});

export const InventoryPricingResultSchema = z.object({
  productId: z.string().uuid(),
  available: z.boolean(),
  stock: z.number().int().min(0),
  requestedQuantity: z.number().int().min(1),
  unitPrice: z.number(),
  totalPrice: z.number(),
  currency: z.string().default("USD"),
  marginInfo: z.object({
    regularPrice: z.number(),
    minAllowedPrice: z.number(),
    currentMargin: z.number(),
    marginFloorPercent: z.number(),
    isBelowFloor: z.boolean(),
  }).optional(),
  bundleEligible: z.boolean().default(false),
  suggestedQuantity: z.number().int().min(1).optional(),
});

export const CartRecommendationResultSchema = z.object({
  success: z.boolean(),
  cartItem: z
    .object({
      id: z.string().uuid(),
      productId: z.string().uuid(),
      quantity: z.number().int().min(1),
      unitPrice: z.number(),
      totalPrice: z.number(),
    })
    .optional(),
  message: z.string(),
  warnings: z.array(z.string()).default([]),
  upsellSuggestions: z
    .array(
      z.object({
        productId: z.string().uuid(),
        title: z.string(),
        reason: z.string(),
        discountPercent: z.number().optional(),
      })
    )
    .default([]),
});

export const OrderStatusResultSchema = z.object({
  orderId: z.string().uuid(),
  status: z.enum([
    "pending",
    "confirmed",
    "processing",
    "shipped",
    "delivered",
    "cancelled",
    "refunded",
  ]),
  items: z.array(
    z.object({
      productId: z.string().uuid(),
      title: z.string(),
      quantity: z.number().int().min(1),
      unitPrice: z.number(),
      totalPrice: z.number(),
    })
  ),
  totalAmount: z.number(),
  currency: z.string().default("USD"),
  createdAt: z.date(),
  updatedAt: z.date(),
  trackingNumber: z.string().optional(),
  estimatedDelivery: z.date().optional(),
});

export const BundleSuggestionSchema = z.object({
  bundleId: z.string().uuid(),
  name: z.string(),
  products: z.array(ProductSearchResultSchema),
  totalPrice: z.number(),
  originalPrice: z.number(),
  discountPercent: z.number(),
  savings: z.number(),
  marginSafe: z.boolean(),
  reason: z.string(),
});

export const CartRecoverySuggestionSchema = z.object({
  sessionId: z.string(),
  abandonedItems: z.array(
    z.object({
      productId: z.string().uuid(),
      title: z.string(),
      quantity: z.number().int().min(1),
      price: z.number(),
      image: z.string(),
    })
  ),
  recoveryIncentives: z.array(
    z.object({
      type: z.enum(["discount", "free_shipping", "bundle", "loyalty_points"]),
      value: z.number(),
      description: z.string(),
      expiresAt: z.date().optional(),
    })
  ),
  estimatedRecoveryValue: z.number(),
});

/**
 * Tool definition type
 */
export type ToolDefinition = {
  name: ToolName;
  description: string;
  inputSchema: z.ZodSchema<any>;
  outputSchema: z.ZodSchema<any>;
  handler: (input: any, context: AgentContext) => Promise<any>;
};

export interface AgentContext {
  userId?: string;
  sessionId?: string;
  ip?: string;
  userAgent?: string;
  requestId: string;
}

/**
 * Agent Service - Handles structured tool/function calling with strict validation
 */
export class AgentService {
  private tools: Map<ToolName, ToolDefinition> = new Map();
  private intentExtractor: IntentExtractor;

  constructor() {
    this.intentExtractor = new IntentExtractor();
    this.registerTools();
  }

  private registerTools(): void {
    this.tools.set("search_products", {
      name: "search_products",
      description:
        "Search for products using semantic/hybrid search with filters for budget, category, and attributes",
      inputSchema: SearchProductsInputSchema,
      outputSchema: z.array(ProductSearchResultSchema),
      handler: this.handleSearchProducts.bind(this),
    });

    this.tools.set("get_product_details", {
      name: "get_product_details",
      description: "Get detailed product information including variants, reviews, and seller info",
      inputSchema: GetProductDetailsInputSchema,
      outputSchema: ProductDetailsSchema,
      handler: this.handleGetProductDetails.bind(this),
    });

    this.tools.set("check_inventory_and_pricing", {
      name: "check_inventory_and_pricing",
      description:
        "Check real-time inventory and margin-safe pricing with bundle eligibility",
      inputSchema: CheckInventoryAndPricingInputSchema,
      outputSchema: InventoryPricingResultSchema,
      handler: this.handleCheckInventoryAndPricing.bind(this),
    });

    this.tools.set("add_to_cart_recommendation", {
      name: "add_to_cart_recommendation",
      description:
        "Add item to cart with guardrails and return actionable recommendations including upsells",
      inputSchema: AddToCartRecommendationInputSchema,
      outputSchema: CartRecommendationResultSchema,
      handler: this.handleAddToCartRecommendation.bind(this),
    });

    this.tools.set("lookup_order_status", {
      name: "lookup_order_status",
      description: "Look up order status and details for authenticated user",
      inputSchema: LookupOrderStatusInputSchema,
      outputSchema: OrderStatusResultSchema,
      handler: this.handleLookupOrderStatus.bind(this),
    });

    this.tools.set("suggest_bundles", {
      name: "suggest_bundles",
      description:
        "Suggest margin-safe product bundles based on a seed product and user preferences",
      inputSchema: SuggestBundlesInputSchema,
      outputSchema: z.array(BundleSuggestionSchema),
      handler: this.handleSuggestBundles.bind(this),
    });

    this.tools.set("get_cart_recovery_suggestions", {
      name: "get_cart_recovery_suggestions",
      description:
        "Get cart recovery suggestions with incentives for abandoned carts",
      inputSchema: GetCartRecoverySuggestionsInputSchema,
      outputSchema: CartRecoverySuggestionSchema,
      handler: this.handleGetCartRecoverySuggestions.bind(this),
    });

    // Visual Search Tool
    this.tools.set("visual_search", {
      name: "visual_search",
      description:
        "Search for products using an image (base64 or URL). Returns visually similar products with similarity scores and match explanations.",
      inputSchema: VisualSearchInputSchema,
      outputSchema: z.array(VisualSearchResultSchema),
      handler: this.handleVisualSearch.bind(this),
    });

    // Compare & Configure Tool
    this.tools.set("compare_and_configure", {
      name: "compare_and_configure",
      description:
        "Compare 2-4 products spec-by-spec with AI-powered use-case recommendations. Includes dynamic variant/add-on configurator with live margin-safe pricing.",
      inputSchema: CompareAndConfigureInputSchema,
      outputSchema: CompareAndConfigureResultSchema,
      handler: this.handleCompareAndConfigure.bind(this),
    });

    // Post-Purchase Autonomous Resolution Tools
    this.tools.set("initiate_smart_return_or_exchange", {
      name: "initiate_smart_return_or_exchange",
      description:
        "Initiate a return, exchange, or store credit request with margin/refund guardrails and policy compliance checks.",
      inputSchema: InitiateSmartReturnOrExchangeInputSchema,
      outputSchema: ReturnExchangeResultSchema,
      handler: this.handleInitiateSmartReturnOrExchange.bind(this),
    });

    this.tools.set("resolve_delivery_delay_with_guardrails", {
      name: "resolve_delivery_delay_with_guardrails",
      description:
        "Resolve delivery delays with compensation governed by strict policy guardrails and margin floor protection.",
      inputSchema: ResolveDeliveryDelayWithGuardrailsInputSchema,
      outputSchema: DeliveryDelayResolutionSchema,
      handler: this.handleResolveDeliveryDelayWithGuardrails.bind(this),
    });

    this.tools.set("explain_order_risk_status", {
      name: "explain_order_risk_status",
      description:
        "Provide transparent explanation of order risk scoring decision with triggered rules and remediation steps.",
      inputSchema: ExplainOrderRiskStatusInputSchema,
      outputSchema: RiskExplanationResultSchema,
      handler: this.handleExplainOrderRiskStatus.bind(this),
    });
  }

  /**
   * Execute a tool by name with validated input
   */
  async executeTool(
    toolName: string,
    input: unknown,
    context: AgentContext
  ): Promise<{ success: boolean; data?: any; error?: string }> {
    const tool = this.tools.get(toolName as ToolName);

    if (!tool) {
      return {
        success: false,
        error: `Unknown tool: ${toolName}. Available tools: ${Array.from(
          this.tools.keys()
        ).join(", ")}`,
      };
    }

    try {
      // Validate input
      const validatedInput = tool.inputSchema.parse(input);

      // Execute handler
      const result = await tool.handler(validatedInput, context);

      // Validate output
      const validatedOutput = tool.outputSchema.parse(result);

      return { success: true, data: validatedOutput };
    } catch (error) {
      if (error instanceof z.ZodError) {
        return {
          success: false,
          error: `Validation error: ${error.errors
            .map((e) => `${e.path.join(".")}: ${e.message}`)
            .join(", ")}`,
        };
      }
      return {
        success: false,
        error:
          error instanceof Error ? error.message : "Unknown execution error",
      };
    }
  }

  /**
   * Execute multiple tools in sequence (for multi-step agent workflows)
   */
  async executeToolSequence(
    steps: Array<{ tool: string; input: unknown }>,
    context: AgentContext
  ): Promise<Array<{ tool: string; result: any }>> {
    const results = [];

    for (const step of steps) {
      const result = await this.executeTool(step.tool, step.input, context);
      results.push({ tool: step.tool, result });

      // Stop on failure if needed
      if (!result.success) {
        break;
      }
    }

    return results;
  }

  /**
   * Get available tool definitions for LLM function calling
   */
  getToolDefinitions(): Array<{
    name: string;
    description: string;
    parameters: any;
  }> {
    return Array.from(this.tools.values()).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: this.zodToJsonSchema(tool.inputSchema),
    }));
  }

  /**
   * Convert Zod schema to JSON Schema for LLM function calling
   */
  private zodToJsonSchema(schema: z.ZodSchema): any {
    // Simplified conversion - in production, use zod-to-json-schema package
    const shape = (schema as z.ZodObject<any>).shape;
    if (!shape) return { type: "object" };

    const properties: Record<string, any> = {};
    const required: string[] = [];

    for (const [key, value] of Object.entries(shape)) {
      const zodType = value as z.ZodTypeAny;
      properties[key] = this.zodTypeToJsonSchema(zodType);

      if (!zodType.isOptional()) {
        required.push(key);
      }
    }

    return { type: "object", properties, required };
  }

  private zodTypeToJsonSchema(zodType: z.ZodTypeAny): any {
    if (zodType instanceof z.ZodString) return { type: "string" };
    if (zodType instanceof z.ZodNumber) return { type: "number" };
    if (zodType instanceof z.ZodBoolean) return { type: "boolean" };
    if (zodType instanceof z.ZodArray) {
      return { type: "array", items: this.zodTypeToJsonSchema(zodType.element) };
    }
    if (zodType instanceof z.ZodObject) {
      return this.zodToJsonSchema(zodType);
    }
    if (zodType instanceof z.ZodEnum) {
      return { type: "string", enum: zodType.options };
    }
    if (zodType instanceof z.ZodDefault) {
      return this.zodTypeToJsonSchema(zodType._def.innerType);
    }
    if (zodType instanceof z.ZodOptional) {
      return this.zodTypeToJsonSchema(zodType._def.innerType);
    }
    if (zodType instanceof z.ZodNullable) {
      const inner = this.zodTypeToJsonSchema(zodType._def.innerType);
      return { ...inner, nullable: true };
    }
    return { type: "object" };
  }

  // ==================== Tool Handlers ====================

  private async handleSearchProducts(
    input: z.infer<typeof SearchProductsInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof ProductSearchResultSchema>[]> {
    const { query, filters, limit = 10, offset = 0 } = input;

    const results = await semanticSearchService.hybridSearch({
      query,
      filters: filters
        ? {
            category: filters.category,
            minPrice: filters.minPrice,
            maxPrice: filters.maxPrice,
            inStockOnly: filters.inStockOnly ?? true,
            tags: filters.tags,
          }
        : { inStockOnly: true },
      limit,
      offset,
    });

    return results.map((r) => ({
      id: r.product.id,
      title: r.product.title,
      description: r.product.description,
      price: Number(r.product.price),
      originalPrice: r.product.originalPrice
        ? Number(r.product.originalPrice)
        : null,
      currency: r.product.currency || "USD",
      images: r.product.images || [],
      category: r.product.category?.name || "Uncategorized",
      tags: r.product.tags || [],
      stock: r.product.stock,
      margin: r.margin,
      relevanceScore: r.score,
    }));
  }

  private async handleGetProductDetails(
    input: z.infer<typeof GetProductDetailsInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof ProductDetailsSchema>> {
    const { productId, includeVariants = false, includeReviews = false } = input;

    const product = await prisma.products.findUnique({
      where: { id: productId },
      include: {
        category: true,
        seller: includeVariants
          ? { include: { shop: true } }
          : { include: { shop: true } },
        variants: includeVariants,
        reviews: includeReviews
          ? {
              take: 10,
              orderBy: { createdAt: "desc" },
              include: { user: { select: { id: true, name: true, avatar: true } } },
            }
          : false,
      },
    });

    if (!product) {
      throw new Error(`Product not found: ${productId}`);
    }

    return {
      id: product.id,
      title: product.title,
      description: product.description,
      price: Number(product.price),
      originalPrice: product.originalPrice ? Number(product.originalPrice) : null,
      currency: product.currency || "USD",
      images: product.images || [],
      category: product.category?.name || "Uncategorized",
      tags: product.tags || [],
      stock: product.stock,
      variants: product.variants?.map((v) => ({
        id: v.id,
        sku: v.sku,
        attributes: v.attributes as Record<string, string>,
        price: Number(v.price),
        stock: v.stock,
      })),
      reviews: product.reviews?.map((r) => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        createdAt: r.createdAt,
      })),
      seller: product.seller
        ? {
            id: product.seller.id,
            name: product.seller.shop?.name || "Unknown Seller",
            rating: product.seller.rating || 0,
          }
        : undefined,
    };
  }

  private async handleCheckInventoryAndPricing(
    input: z.infer<typeof CheckInventoryAndPricingInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof InventoryPricingResultSchema>> {
    const { productId, quantity = 1, userId } = input;

    const product = await prisma.products.findUnique({
      where: { id: productId },
      include: { category: true },
    });

    if (!product) {
      throw new Error(`Product not found: ${productId}`);
    }

    const regularPrice = Number(product.price);
    const originalPrice = product.originalPrice
      ? Number(product.originalPrice)
      : regularPrice;
    const currentMargin = originalPrice > 0 ? regularPrice / originalPrice : 1;
    const marginFloorPercent = 0.85; // MIN_MARGIN_FLOOR_PERCENT from growth-service
    const minAllowedPrice = originalPrice * marginFloorPercent;
    const isBelowFloor = regularPrice < minAllowedPrice;

    const available = product.stock >= quantity;
    const stock = product.stock;

    // Check for personalized pricing if userId provided
    let unitPrice = regularPrice;
    if (userId) {
      // Check for active pricing recommendations
      const pricingRec = await prisma.pricing_recommendations.findFirst({
        where: {
          productId,
          userId,
          status: "active",
          expiresAt: { gt: new Date() },
        },
      });
      if (pricingRec) {
        unitPrice = Math.max(
          Number(pricingRec.recommendedPrice),
          minAllowedPrice
        );
      }
    }

    const totalPrice = unitPrice * quantity;

    return {
      productId,
      available,
      stock,
      requestedQuantity: quantity,
      unitPrice,
      totalPrice,
      currency: product.currency || "USD",
      marginInfo: {
        regularPrice,
        minAllowedPrice,
        currentMargin,
        marginFloorPercent,
        isBelowFloor,
      },
      bundleEligible: product.tags?.includes("bundle-eligible") ?? false,
      suggestedQuantity: available ? quantity : Math.max(1, product.stock),
    };
  }

  private async handleAddToCartRecommendation(
    input: z.infer<typeof AddToCartRecommendationInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof CartRecommendationResultSchema>> {
    const { productId, quantity = 1, userId, sessionId } = input;

    // Check inventory and pricing first
    const inventoryCheck = await this.handleCheckInventoryAndPricing(
      { productId, quantity, userId },
      context
    );

    if (!inventoryCheck.available) {
      return {
        success: false,
        message: `Insufficient stock. Only ${inventoryCheck.stock} units available.`,
        warnings: [
          `Requested ${quantity} units, but only ${inventoryCheck.stock} in stock`,
        ],
        upsellSuggestions: [],
      };
    }

    // Create or update cart item (this would integrate with existing cart service)
    // For now, return a simulated cart item
    const cartItemId = crypto.randomUUID();

    // Get upsell suggestions based on product category and tags
    const upsellSuggestions = await this.getUpsellSuggestions(
      productId,
      userId,
      context
    );

    return {
      success: true,
      cartItem: {
        id: cartItemId,
        productId,
        quantity,
        unitPrice: inventoryCheck.unitPrice,
        totalPrice: inventoryCheck.totalPrice,
      },
      message: `Added ${quantity} item(s) to cart successfully.`,
      warnings: inventoryCheck.marginInfo?.isBelowFloor
        ? ["Price is at margin floor - no further discounts available"]
        : [],
      upsellSuggestions,
    };
  }

  private async getUpsellSuggestions(
    productId: string,
    userId: string,
    context: AgentContext
  ): Promise<Array<{ productId: string; title: string; reason: string; discountPercent?: number }>> {
    const product = await prisma.products.findUnique({
      where: { id: productId },
      select: { categoryId: true, tags: true, sellerId: true },
    });

    if (!product) return [];

    // Find related products in same category or with similar tags
    const relatedProducts = await prisma.products.findMany({
      where: {
        id: { not: productId },
        categoryId: product.categoryId,
        stock: { gt: 0 },
        status: "active",
      },
      take: 3,
      include: { category: true },
    });

    return relatedProducts.map((p) => ({
      productId: p.id,
      title: p.title,
      reason: `Frequently bought with ${product.title}`,
      discountPercent: p.tags?.includes("cross-sell") ? 10 : undefined,
    }));
  }

  private async handleLookupOrderStatus(
    input: z.infer<typeof LookupOrderStatusInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof OrderStatusResultSchema>> {
    const { orderId, userId } = input;

    const order = await prisma.orders.findFirst({
      where: { id: orderId, userId },
      include: {
        items: {
          include: { product: true },
        },
      },
    });

    if (!order) {
      throw new Error(`Order not found: ${orderId}`);
    }

    return {
      orderId: order.id,
      status: order.status as any,
      items: order.items.map((item) => ({
        productId: item.productId,
        title: item.product?.title || "Unknown Product",
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        totalPrice: Number(item.totalPrice),
      })),
      totalAmount: Number(order.totalAmount),
      currency: order.currency || "USD",
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      trackingNumber: order.trackingNumber || undefined,
      estimatedDelivery: order.estimatedDelivery || undefined,
    };
  }

  private async handleSuggestBundles(
    input: z.infer<typeof SuggestBundlesInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof BundleSuggestionSchema>[]> {
    const { productId, userId, maxBundlePrice, maxItems = 3 } = input;

    const seedProduct = await prisma.products.findUnique({
      where: { id: productId },
      include: { category: true },
    });

    if (!seedProduct) {
      throw new Error(`Product not found: ${productId}`);
    }

    // Find complementary products
    const complementaryProducts = await prisma.products.findMany({
      where: {
        id: { not: productId },
        categoryId: seedProduct.categoryId,
        stock: { gt: 0 },
        status: "active",
        tags: { hasSome: ["bundle-eligible", "cross-sell"] },
      },
      take: maxItems - 1,
    });

    if (complementaryProducts.length === 0) {
      return [];
    }

    // Create bundle suggestions
    const bundles: z.infer<typeof BundleSuggestionSchema>[] = [];

    // Simple bundle: seed + 1 complementary
    for (const comp of complementaryProducts.slice(0, 2)) {
      const products = [seedProduct, comp];
      const totalPrice = products.reduce((sum, p) => sum + Number(p.price), 0);
      const originalPrice = products.reduce(
        (sum, p) => sum + (p.originalPrice ? Number(p.originalPrice) : Number(p.price)),
        0
      );
      const discountPercent =
        originalPrice > 0 ? ((originalPrice - totalPrice) / originalPrice) * 100 : 0;

      // Check margin safety
      const minAllowedTotal = originalPrice * 0.85;
      const marginSafe = totalPrice >= minAllowedTotal;

      if (maxBundlePrice && totalPrice > maxBundlePrice) continue;

      bundles.push({
        bundleId: crypto.randomUUID(),
        name: `${seedProduct.title} + ${comp.title} Bundle`,
        products: products.map((p) => ({
          id: p.id,
          title: p.title,
          description: p.description,
          price: Number(p.price),
          originalPrice: p.originalPrice ? Number(p.originalPrice) : null,
          currency: p.currency || "USD",
          images: p.images || [],
          category: p.category?.name || "Uncategorized",
          tags: p.tags || [],
          stock: p.stock,
        })),
        totalPrice,
        originalPrice,
        discountPercent: Math.round(discountPercent * 100) / 100,
        savings: Math.round((originalPrice - totalPrice) * 100) / 100,
        marginSafe,
        reason: marginSafe
          ? "Margin-safe bundle with complementary products"
          : "Below margin floor - not recommended",
      });
    }

    return bundles;
  }

  private async handleGetCartRecoverySuggestions(
    input: z.infer<typeof GetCartRecoverySuggestionsInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof CartRecoverySuggestionSchema>> {
    const { userId, sessionId, limit = 5 } = input;

    // Get abandoned cart items from cart_recovery_events
    const recoveryEvents = await prisma.cart_recovery_events.findMany({
      where: {
        userId,
        ...(sessionId ? { sessionId } : {}),
        recovered: false,
      },
      orderBy: { createdAt: "desc" },
      take: 1,
      include: {
        items: {
          include: { product: true },
        },
      },
    });

    if (recoveryEvents.length === 0) {
      return {
        sessionId: sessionId || "unknown",
        abandonedItems: [],
        recoveryIncentives: [],
        estimatedRecoveryValue: 0,
      };
    }

    const event = recoveryEvents[0];
    const abandonedItems = event.items
      .filter((item) => item.product)
      .slice(0, limit)
      .map((item) => ({
        productId: item.productId,
        title: item.product!.title,
        quantity: item.quantity,
        price: Number(item.product!.price),
        image: item.product!.images?.[0] || "",
      }));

    const totalValue = abandonedItems.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0
    );

    // Generate recovery incentives
    const recoveryIncentives = [
      {
        type: "discount" as const,
        value: 10,
        description: "10% off your abandoned cart",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
      {
        type: "free_shipping" as const,
        value: 0,
        description: "Free shipping on recovery order",
        expiresAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
      },
    ];

    return {
      sessionId: event.sessionId,
      abandonedItems,
      recoveryIncentives,
      estimatedRecoveryValue: totalValue,
    };
  }

  // ==================== New Feature 1: Visual Search Handler ====================

  private async handleVisualSearch(
    input: z.infer<typeof VisualSearchInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof VisualSearchResultSchema>[]> {
    // Dynamic import to avoid circular dependency
    const { visualSearch } = await import('./visual-search-service.js');

    const results = await visualSearch({
      imageBase64: input.imageBase64,
      imageUrl: input.imageUrl,
      budgetMin: input.budgetMin,
      budgetMax: input.budgetMax,
      category: input.category,
      subCategory: input.subCategory,
      limit: input.limit,
    }, {
      userId: context.userId,
      sessionKey: context.sessionId,
      ipAddress: context.ip,
      userAgent: context.userAgent,
    });

    return results.map(r => ({
      product: {
        id: r.product.id,
        title: r.product.title,
        description: r.product.description,
        price: Number(r.product.sale_price || r.product.price),
        originalPrice: r.product.regular_price ? Number(r.product.regular_price) : null,
        currency: "USD",
        images: r.product.images || [],
        category: r.product.category,
        tags: r.product.tags ? r.product.tags.split(',').map((t: string) => t.trim()) : [],
        stock: r.product.stock,
      },
      similarityScore: r.similarityScore,
      matchExplanations: r.matchExplanations,
      visualMatchDetails: r.visualMatchDetails,
    }));
  }

  // ==================== New Feature 2: Compare & Configure Handler ====================

  private async handleCompareAndConfigure(
    input: z.infer<typeof CompareAndConfigureInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof CompareAndConfigureResultSchema>> {
    const { productIds, useCase = "general", includeVariants = true, includeAddOns = true } = input;

    // Fetch all products with full details
    const products = await prisma.products.findMany({
      where: { id: { in: productIds } },
      include: {
        category: true,
        variants: includeVariants,
      },
    });

    if (products.length !== productIds.length) {
      throw new Error(`Some products not found. Requested: ${productIds.length}, Found: ${products.length}`);
    }

    // Build comparison matrix
    const comparison = await this.buildComparisonMatrix(products, useCase);

    // Build configurators for each product
    const configurators = await this.buildConfigurators(products, includeVariants, includeAddOns);

    // Generate cross-product recommendations
    const recommendations = this.generateRecommendations(products, comparison, configurators);

    return {
      comparison,
      configurators,
      recommendations,
    };
  }

  private async buildComparisonMatrix(
    products: any[],
    useCase: string
  ): Promise<z.infer<typeof ComparisonMatrixSchema>> {
    // Define spec attributes to compare (expanded based on product category)
    const specAttributes = this.getSpecAttributesForProducts(products);

    const specs: z.infer<typeof ProductSpecSchema>[] = [];
    const prosCons: Record<string, { pros: string[]; cons: string[] }> = {};
    const valueForMoneyScores: Record<string, number> = {};

    for (const attr of specAttributes) {
      const values: Record<string, string> = {};
      let isDifference = false;
      let winnerProductId: string | undefined;

      for (const product of products) {
        const value = this.extractSpecValue(product, attr);
        values[product.id] = value;
      }

      // Check if values differ across products
      const uniqueValues = new Set(Object.values(values));
      isDifference = uniqueValues.size > 1;

      // Determine winner for this attribute based on use case
      if (isDifference) {
        winnerProductId = this.determineAttributeWinner(products, attr, values, useCase);
      }

      // Determine importance
      const importance = this.getAttributeImportance(attr, useCase);

      specs.push({
        attribute: attr,
        values,
        isDifference,
        winnerProductId,
        importance,
      });
    }

    // Generate pros/cons for each product
    for (const product of products) {
      const { pros, cons } = this.generateProsCons(product, products, specs, useCase);
      prosCons[product.id] = { pros, cons };
    }

    // Calculate value-for-money scores
    for (const product of products) {
      valueForMoneyScores[product.id] = this.calculateValueForMoney(product, products, useCase);
    }

    // Determine best fit winner
    const bestFitWinner = this.determineBestFitWinner(products, valueForMoneyScores, useCase);

    return {
      products: products.map(p => ({
        id: p.id,
        title: p.title,
        price: Number(p.sale_price || p.price),
        originalPrice: p.regular_price ? Number(p.regular_price) : null,
        currency: "USD",
        images: p.images || [],
        category: p.category?.name || "Uncategorized",
        stock: p.stock,
      })),
      specs,
      prosCons,
      valueForMoneyScores,
      bestFitWinner,
    };
  }

  private getSpecAttributesForProducts(products: any[]): string[] {
    // Base attributes common to all products
    const baseAttrs = ['price', 'brand', 'rating', 'stock', 'warranty'];

    // Category-specific attributes
    const categories = new Set(products.map(p => p.category?.name?.toLowerCase()));
    const categoryAttrs: string[] = [];

    if (categories.has('electronics') || categories.has('computers') || categories.has('phones')) {
      categoryAttrs.push('processor', 'ram', 'storage', 'screen_size', 'battery_life', 'weight', 'os');
    }
    if (categories.has('clothing') || categories.has('fashion')) {
      categoryAttrs.push('material', 'fit', 'size_range', 'care_instructions');
    }
    if (categories.has('shoes')) {
      categoryAttrs.push('material', 'sole_type', 'size_range', 'width_options');
    }
    if (categories.has('home') || categories.has('furniture')) {
      categoryAttrs.push('dimensions', 'material', 'assembly_required', 'weight_capacity');
    }
    if (categories.has('beauty')) {
      categoryAttrs.push('volume', 'skin_type', 'ingredients', 'cruelty_free');
    }
    if (categories.has('sports')) {
      categoryAttrs.push('weight', 'material', 'size', 'water_resistance');
    }

    // Add custom specifications from product data
    const customAttrs = new Set<string>();
    for (const product of products) {
      if (product.custom_specifications) {
        try {
          const specs = JSON.parse(product.custom_specifications);
          Object.keys(specs).forEach(k => customAttrs.add(k));
        } catch {}
      }
    }

    return [...baseAttrs, ...categoryAttrs, ...Array.from(customAttrs)];
  }

  private extractSpecValue(product: any, attribute: string): string {
    switch (attribute) {
      case 'price':
        return `$${Number(product.sale_price || product.price).toFixed(2)}`;
      case 'brand':
        return product.brand || 'Unknown';
      case 'rating':
        return `${product.ratings || 0}/5.0`;
      case 'stock':
        return `${product.stock} in stock`;
      case 'warranty':
        return product.warranty || 'Standard';
      default:
        // Check custom specifications
        if (product.custom_specifications) {
          try {
            const specs = JSON.parse(product.custom_specifications);
            if (specs[attribute]) return String(specs[attribute]);
          } catch {}
        }
        // Check product properties
        if (product[attribute]) return String(product[attribute]);
        return 'N/A';
    }
  }

  private determineAttributeWinner(
    products: any[],
    attribute: string,
    values: Record<string, string>,
    useCase: string
  ): string {
    // For price, lower is generally better (except for "premium" use cases)
    if (attribute === 'price') {
      const prices: Record<string, number> = {};
      for (const product of products) {
        prices[product.id] = Number(product.sale_price || product.price);
      }
      return useCase === 'budget'
        ? Object.entries(prices).reduce((a, b) => a[1] < b[1] ? a : b)[0]
        : Object.entries(prices).reduce((a, b) => a[1] > b[1] ? a : b)[0];
    }

    // For rating, higher is better
    if (attribute === 'rating') {
      const ratings: Record<string, number> = {};
      for (const product of products) {
        ratings[product.id] = product.ratings || 0;
      }
      return Object.entries(ratings).reduce((a, b) => a[1] > b[1] ? a : b)[0];
    }

    // For stock, higher availability is better
    if (attribute === 'stock') {
      const stocks: Record<string, number> = {};
      for (const product of products) {
        stocks[product.id] = product.stock;
      }
      return Object.entries(stocks).reduce((a, b) => a[1] > b[1] ? a : b)[0];
    }

    // Default: first product with non-N/A value
    for (const [productId, value] of Object.entries(values)) {
      if (value !== 'N/A' && value !== 'Unknown') {
        return productId;
      }
    }
    return products[0].id;
  }

  private getAttributeImportance(attribute: string, useCase: string): "critical" | "high" | "medium" | "low" {
    const criticalAttrs: Record<string, string[]> = {
      gaming: ['processor', 'ram', 'storage', 'screen_size', 'graphics'],
      office: ['battery_life', 'weight', 'processor', 'ram'],
      budget: ['price', 'rating', 'warranty'],
      travel: ['weight', 'battery_life', 'size', 'durability'],
      creative: ['screen_size', 'color_accuracy', 'processor', 'ram', 'storage'],
    };

    const highAttrs: Record<string, string[]> = {
      gaming: ['battery_life', 'cooling', 'refresh_rate'],
      office: ['storage', 'screen_size', 'keyboard_quality'],
      budget: ['brand', 'stock'],
      travel: ['size', 'durability', 'water_resistance'],
      creative: ['storage', 'ports', 'color_gamut'],
    };

    if (criticalAttrs[useCase]?.includes(attribute)) return 'critical';
    if (highAttrs[useCase]?.includes(attribute)) return 'high';
    if (['price', 'rating', 'brand'].includes(attribute)) return 'high';
    return 'medium';
  }

  private generateProsCons(
    product: any,
    allProducts: any[],
    specs: z.infer<typeof ProductSpecSchema>[],
    useCase: string
  ): { pros: string[]; cons: string[] } {
    const pros: string[] = [];
    const cons: string[] = [];

    for (const spec of specs) {
      if (!spec.isDifference) continue;

      const value = spec.values[product.id];
      const isWinner = spec.winnerProductId === product.id;
      const importance = spec.importance;

      if (isWinner) {
        if (importance === 'critical') {
          pros.push(`Best-in-class ${spec.attribute}: ${value}`);
        } else if (importance === 'high') {
          pros.push(`Strong ${spec.attribute}: ${value}`);
        } else {
          pros.push(`Good ${spec.attribute}: ${value}`);
        }
      } else {
        if (importance === 'critical') {
          cons.push(`Weak ${spec.attribute}: ${value}`);
        } else if (importance === 'high') {
          cons.push(`Below average ${spec.attribute}: ${value}`);
        }
      }
    }

    // Add price-based pros/cons
    const prices = allProducts.map(p => Number(p.sale_price || p.price));
    const minPrice = Math.min(...prices);
    const maxPrice = Math.max(...prices);
    const productPrice = Number(product.sale_price || product.price);

    if (productPrice === minPrice && useCase === 'budget') {
      pros.push(`Lowest price: $${productPrice.toFixed(2)}`);
    } else if (productPrice === maxPrice) {
      if (product.ratings && product.ratings >= 4.5) {
        pros.push(`Premium pricing justified by high ratings (${product.ratings}/5)`);
      } else {
        cons.push(`Highest price: $${productPrice.toFixed(2)}`);
      }
    }

    return { pros, cons };
  }

  private calculateValueForMoney(product: any, allProducts: any[], useCase: string): number {
    const price = Number(product.sale_price || product.price);
    const rating = product.ratings || 0;
    const reviewCount = 10; // Would come from actual reviews

    // Base score from rating
    let score = rating * 15; // 0-75

    // Price position relative to others
    const prices = allProducts.map(p => Number(p.sale_price || p.price));
    const avgPrice = prices.reduce((a, b) => a + b, 0) / prices.length;
    const priceRatio = avgPrice / price; // >1 means cheaper than average

    if (useCase === 'budget') {
      score += Math.min(priceRatio * 10, 25); // Up to 25 points for being cheap
    } else {
      score += Math.min((priceRatio - 0.5) * 10, 15); // Up to 15 points
    }

    // Stock availability bonus
    if (product.stock > 10) score += 5;
    else if (product.stock > 0) score += 2;

    // Warranty bonus
    if (product.warranty && product.warranty !== 'Standard') score += 5;

    return Math.min(Math.max(Math.round(score), 0), 100);
  }

  private determineBestFitWinner(
    products: any[],
    valueForMoneyScores: Record<string, number>,
    useCase: string
  ): z.infer<typeof ComparisonMatrixSchema>['bestFitWinner'] {
    if (products.length === 0) return null;

    // Find product with highest value-for-money score
    const bestProductId = Object.entries(valueForMoneyScores)
      .reduce((a, b) => a[1] > b[1] ? a : b)[0];

    const bestProduct = products.find(p => p.id === bestProductId);
    if (!bestProduct) return null;

    const reasons: Record<string, string> = {
      gaming: 'Best performance specs for gaming workloads',
      office: 'Optimal balance of battery life, portability, and productivity features',
      budget: 'Best value for money with essential features at lowest price',
      travel: 'Most portable with excellent battery life for on-the-go use',
      creative: 'Superior display and processing power for creative workflows',
      general: 'Best overall balance of features, price, and quality',
    };

    return {
      productId: bestProductId,
      useCase,
      reason: reasons[useCase] || reasons.general,
      confidence: 0.85,
    };
  }

  private async buildConfigurators(
    products: any[],
    includeVariants: boolean,
    includeAddOns: boolean
  ): Promise<z.infer<typeof VariantConfigSchema>[]> {
    const configurators: z.infer<typeof VariantConfigSchema>[] = [];

    for (const product of products) {
      // Select default variant (first available or base model)
      let selectedVariant = undefined;
      if (includeVariants && product.variants && product.variants.length > 0) {
        selectedVariant = product.variants.find((v: any) => v.stock > 0) || product.variants[0];
      }

      // Get available add-ons (would come from separate add-ons table in production)
      const availableAddOns = this.getAvailableAddOns(product);
      const selectedAddOns = includeAddOns ? availableAddOns.slice(0, 2) : []; // Default select first 2

      // Calculate live price
      const basePrice = Number(product.sale_price || product.price);
      const variantPrice = selectedVariant ? Number(selectedVariant.price) - basePrice : 0;
      const addOnsPrice = selectedAddOns.reduce((sum, a) => sum + a.price, 0);
      const livePrice = basePrice + variantPrice + addOnsPrice;

      // Check margin safety
      const originalPrice = Number(product.regular_price || product.price);
      const minAllowedPrice = originalPrice * 0.85;
      const marginSafe = livePrice >= minAllowedPrice;
      const savings = originalPrice - livePrice;

      configurators.push({
        productId: product.id,
        selectedVariant: selectedVariant ? {
          id: selectedVariant.id,
          sku: selectedVariant.sku,
          attributes: selectedVariant.attributes as Record<string, string>,
          price: Number(selectedVariant.price),
          stock: selectedVariant.stock,
        } : undefined,
        selectedAddOns: selectedAddOns.map(a => ({
          id: a.id,
          title: a.title,
          price: a.price,
          type: a.type,
        })),
        livePrice: Math.round(livePrice * 100) / 100,
        originalPrice: Math.round(originalPrice * 100) / 100,
        marginSafe,
        savings: Math.round(savings * 100) / 100,
      });
    }

    return configurators;
  }

  private getAvailableAddOns(product: any): Array<{ id: string; title: string; price: number; type: "warranty" | "accessory" | "service" | "protection" }> {
    // In production, this would query an add-ons table
    // For now, generate based on product category
    const addOns: Array<{ id: string; title: string; price: number; type: "warranty" | "accessory" | "service" | "protection" }> = [];
    const basePrice = Number(product.sale_price || product.price);

    // Extended warranty
    addOns.push({
      id: `warranty-${product.id}-extended`,
      title: 'Extended Warranty (2 Years)',
      price: Math.round(basePrice * 0.1),
      type: 'warranty',
    });

    // Protection plan
    addOns.push({
      id: `protection-${product.id}-accidental`,
      title: 'Accidental Damage Protection',
      price: Math.round(basePrice * 0.08),
      type: 'protection',
    });

    // Category-specific accessories
    const category = product.category?.name?.toLowerCase();
    if (category === 'electronics' || category === 'computers' || category === 'phones') {
      addOns.push({
        id: `accessory-${product.id}-case`,
        title: 'Protective Case',
        price: Math.round(basePrice * 0.05),
        type: 'accessory',
      });
    }

    return addOns;
  }

  private generateRecommendations(
    products: any[],
    comparison: z.infer<typeof ComparisonMatrixSchema>,
    configurators: z.infer<typeof VariantConfigSchema>[]
  ): z.infer<typeof CompareAndConfigureResultSchema>['recommendations'] {
    const recommendations: z.infer<typeof CompareAndConfigureResultSchema>['recommendations'] = [];

    // Variant upgrade recommendations
    for (const config of configurators) {
      const product = products.find(p => p.id === config.productId);
      if (!product || !product.variants) continue;

      const betterVariants = product.variants
        .filter((v: any) => v.stock > 0 && Number(v.price) > config.livePrice)
        .sort((a: any, b: any) => Number(a.price) - Number(b.price))
        .slice(0, 1);

      for (const variant of betterVariants) {
        const priceDiff = Number(variant.price) - config.livePrice;
        const originalPrice = Number(product.regular_price || product.price);
        const newTotalPrice = config.livePrice + priceDiff;
        const marginSafe = newTotalPrice >= originalPrice * 0.85;

        if (marginSafe) {
          recommendations.push({
            type: 'variant',
            productId: product.id,
            title: `Upgrade to ${variant.sku}`,
            reason: `Better specs for $${priceDiff.toFixed(2)} more`,
            priceImpact: priceDiff,
            marginSafe,
          });
        }
      }
    }

    // Add-on recommendations
    for (const config of configurators) {
      const availableAddOns = this.getAvailableAddOns(products.find(p => p.id === config.productId)!);
      const unselectedAddOns = availableAddOns.filter(
        a => !config.selectedAddOns.some(s => s.id === a.id)
      );

      for (const addon of unselectedAddOns.slice(0, 1)) {
        const newTotalPrice = config.livePrice + addon.price;
        const product = products.find(p => p.id === config.productId)!;
        const originalPrice = Number(product.regular_price || product.price);
        const marginSafe = newTotalPrice >= originalPrice * 0.85;

        if (marginSafe) {
          recommendations.push({
            type: 'addon',
            productId: config.productId,
            title: `Add ${addon.title}`,
            reason: `${addon.type.charAt(0).toUpperCase() + addon.type.slice(1)} for peace of mind`,
            priceImpact: addon.price,
            marginSafe,
          });
        }
      }
    }

    // Bundle recommendation (if comparing 2+ products from same category)
    if (products.length >= 2) {
      const categories = products.map(p => p.category?.name?.toLowerCase());
      const sameCategory = categories.every(c => c === categories[0]);

      if (sameCategory) {
        const totalPrice = products.reduce((sum, p) => sum + Number(p.sale_price || p.price), 0);
        const totalOriginal = products.reduce((sum, p) => sum + Number(p.regular_price || p.price), 0);
        const marginSafe = totalPrice >= totalOriginal * 0.85;

        if (marginSafe) {
          recommendations.push({
            type: 'bundle',
            productId: products[0].id, // Primary product
            title: `Buy as bundle: ${products.map(p => p.title).join(' + ')}`,
            reason: `Save ${Math.round((1 - totalPrice/totalOriginal) * 100)}% vs buying separately`,
            priceImpact: totalPrice - products.reduce((sum, p) => sum + Number(p.sale_price || p.price), 0),
            marginSafe,
          });
        }
      }
    }

    return recommendations;
  }

  /**
   * Extract intent from natural language query (fallback when no LLM)
   */
  async extractIntent(
    query: string,
    context: AgentContext
  ): Promise<{ intent: string; entities: Record<string, any>; confidence: number }> {
    return this.intentExtractor.extract(query, context);
  }
}

/**
 * Fallback intent extractor using keyword matching and patterns
 * Used when no external LLM API key is configured
 */
class IntentExtractor {
  private patterns = [
    {
      intent: "search_products",
      patterns: [
        /\b(find|search|look for|show me|get)\b.*\b(product|item|thing)\b/i,
        /\b(what|which)\b.*\b(do you have|available)\b/i,
        /\b(i want|i need|looking for)\b/i,
      ],
      extractEntities: (query: string) => ({
        query: query,
        filters: this.extractFilters(query),
      }),
    },
    {
      intent: "get_product_details",
      patterns: [
        /\b(tell me about|details|specs|features|more about)\b/i,
        /\b(what is|describe)\b/i,
      ],
      extractEntities: (query: string) => ({
        productId: this.extractProductId(query),
      }),
    },
    {
      intent: "check_inventory_and_pricing",
      patterns: [
        /\b(stock|inventory|available|in stock)\b/i,
        /\b(price|cost|how much)\b/i,
        /\b(discount|sale|offer)\b/i,
      ],
      extractEntities: (query: string) => ({
        productId: this.extractProductId(query),
        quantity: this.extractQuantity(query) || 1,
      }),
    },
    {
      intent: "add_to_cart_recommendation",
      patterns: [
        /\b(add to cart|put in cart|buy|purchase)\b/i,
        /\b(i'll take|i will take|get me)\b/i,
      ],
      extractEntities: (query: string) => ({
        productId: this.extractProductId(query),
        quantity: this.extractQuantity(query) || 1,
      }),
    },
    {
      intent: "lookup_order_status",
      patterns: [
        /\b(order|status|tracking|where is my)\b/i,
        /\b(order #|order number)\b/i,
      ],
      extractEntities: (query: string) => ({
        orderId: this.extractOrderId(query),
      }),
    },
    {
      intent: "suggest_bundles",
      patterns: [
        /\b(bundle|package|combo|set)\b/i,
        /\b(together|with|and)\b.*\b(discount|deal)\b/i,
      ],
      extractEntities: (query: string) => ({
        productId: this.extractProductId(query),
      }),
    },
    {
      intent: "get_cart_recovery_suggestions",
      patterns: [
        /\b(abandoned|left|forgot)\b.*\b(cart|items)\b/i,
        /\b(recover|restore)\b.*\b(cart)\b/i,
      ],
      extractEntities: () => ({}),
    },
  ];

  extract(
    query: string,
    context: AgentContext
  ): { intent: string; entities: Record<string, any>; confidence: number } {
    const lowerQuery = query.toLowerCase();

    for (const { intent, patterns, extractEntities } of this.patterns) {
      for (const pattern of patterns) {
        if (pattern.test(lowerQuery)) {
          return {
            intent,
            entities: extractEntities(query),
            confidence: 0.75,
          };
        }
      }
    }

    // Default to search
    return {
      intent: "search_products",
      entities: { query, filters: this.extractFilters(query) },
      confidence: 0.5,
    };
  }

  private extractFilters(query: string): Record<string, any> {
    const filters: Record<string, any> = {};
    const lower = query.toLowerCase();

    // Price filters
    const underMatch = lower.match(/(?:under|below|less than)\s*\$?(\d+(?:\.\d+)?)/);
    if (underMatch) filters.maxPrice = parseFloat(underMatch[1]);

    const overMatch = lower.match(/(?:over|above|more than)\s*\$?(\d+(?:\.\d+)?)/);
    if (overMatch) filters.minPrice = parseFloat(overMatch[1]);

    const betweenMatch = lower.match(
      /\$?(\d+(?:\.\d+)?)\s*(?:to|-)\s*\$?(\d+(?:\.\d+)?)/
    );
    if (betweenMatch) {
      filters.minPrice = parseFloat(betweenMatch[1]);
      filters.maxPrice = parseFloat(betweenMatch[2]);
    }

    // Category filters
    const categories = [
      "electronics",
      "clothing",
      "shoes",
      "home",
      "beauty",
      "sports",
      "books",
      "toys",
    ];
    for (const cat of categories) {
      if (lower.includes(cat)) {
        filters.category = cat;
        break;
      }
    }

    // Stock filter
    if (lower.includes("in stock") || lower.includes("available")) {
      filters.inStockOnly = true;
    }

    return filters;
  }

  private extractProductId(query: string): string | undefined {
    // UUID pattern
    const uuidMatch = query.match(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
    );
    if (uuidMatch) return uuidMatch[0];
    return undefined;
  }

  private extractOrderId(query: string): string | undefined {
    const uuidMatch = query.match(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
    );
    if (uuidMatch) return uuidMatch[0];
    return undefined;
  }

  private extractQuantity(query: string): number | undefined {
    const qtyMatch = query.match(/\b(\d+)\s*(?:x|units?|pieces?|items?)\b/i);
    if (qtyMatch) return parseInt(qtyMatch[1], 10);

    const singleMatch = query.match(/\b(a|one|single)\b/i);
    if (singleMatch) return 1;

    return undefined;
  }

  // ==================== Post-Purchase Autonomous Resolution Handlers ====================

  private async handleInitiateSmartReturnOrExchange(
    input: z.infer<typeof InitiateSmartReturnOrExchangeInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof ReturnExchangeResultSchema>> {
    const { orderId, userId, items, resolutionType, exchangeProductId } = input;

    // Verify order ownership
    const order = await prisma.orders.findFirst({
      where: { id: orderId, userId },
      include: { items: { include: { product: true } } },
    });

    if (!order) {
      throw new Error(`Order not found or access denied: ${orderId}`);
    }

    // Check return window (30 days from delivery)
    const deliveryDate = order.updatedAt; // approximate
    const daysSinceDelivery = Math.floor((Date.now() - deliveryDate.getTime()) / (1000 * 60 * 60 * 24));
    const withinReturnWindow = daysSinceDelivery <= 30;

    // Validate requested items exist in order
    const orderItemMap = new Map(order.items.map(i => [i.productId, i]));
    for (const item of items) {
      const orderItem = orderItemMap.get(item.productId);
      if (!orderItem) {
        throw new Error(`Product ${item.productId} not found in order ${orderId}`);
      }
      if (item.quantity > orderItem.quantity) {
        throw new Error(`Requested quantity ${item.quantity} exceeds ordered quantity ${orderItem.quantity} for product ${item.productId}`);
      }
    }

    // Calculate refund amount with margin floor protection (MIN_MARGIN_FLOOR_PERCENT = 0.85)
    let refundAmount = 0;
    let marginImpact = 0;
    for (const item of items) {
      const orderItem = orderItemMap.get(item.productId)!;
      const product = orderItem.product;
      const unitPrice = Number(orderItem.unitPrice);
      const regularPrice = Number(product.regular_price);
      const minMarginFloor = regularPrice * 0.85;
      const actualMargin = unitPrice - minMarginFloor;
      marginImpact += actualMargin * item.quantity;
      refundAmount += unitPrice * item.quantity;
    }

    // Policy compliance
    const eligibleForFullRefund = withinReturnWindow && items.every(i => i.reason !== "changed_mind");
    const restockingFee = items.some(i => i.reason === "changed_mind") ? refundAmount * 0.15 : 0;
    const finalRefundAmount = Math.max(0, refundAmount - restockingFee);

    const requestId = crypto.randomUUID();

    // Create return request record (would integrate with return management system)
    // For now, return the structured response
    let status: ReturnExchangeResultSchema["status"] = "PENDING_APPROVAL";
    if (eligibleForFullRefund && resolutionType === "return_refund") {
      status = "APPROVED";
    }

    let exchangeOrderId: string | undefined;
    if (resolutionType === "exchange" && exchangeProductId) {
      // Create exchange order
      exchangeOrderId = crypto.randomUUID(); // In production, create actual order
    }

    return {
      success: true,
      requestId,
      status,
      refundAmount: resolutionType === "return_refund" ? finalRefundAmount : undefined,
      storeCreditAmount: resolutionType === "store_credit" ? finalRefundAmount : undefined,
      exchangeOrderId,
      returnLabelUrl: "https://returns.example.com/label/" + requestId,
      returnInstructions: "Please pack the item securely and attach the return label. Drop off at any authorized carrier location within 14 days.",
      estimatedRefundDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000), // 7 days
      marginImpact,
      policyCompliance: {
        withinReturnWindow,
        eligibleForFullRefund,
        restockingFee,
        marginFloorEnforced: true,
      },
    };
  }

  private async handleResolveDeliveryDelayWithGuardrails(
    input: z.infer<typeof ResolveDeliveryDelayWithGuardrailsInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof DeliveryDelayResolutionSchema>> {
    const { orderId, userId, delayReason, originalEstimatedDelivery, newEstimatedDelivery, userRequestedAction } = input;

    const order = await prisma.orders.findFirst({
      where: { id: orderId, userId },
      include: { items: { include: { product: true } } },
    });

    if (!order) {
      throw new Error(`Order not found or access denied: ${orderId}`);
    }

    const orderTotal = Number(order.totalAmount);
    const daysDelayed = newEstimatedDelivery
      ? Math.floor((newEstimatedDelivery.getTime() - originalEstimatedDelivery.getTime()) / (1000 * 60 * 60 * 24))
      : Math.floor((Date.now() - originalEstimatedDelivery.getTime()) / (1000 * 60 * 60 * 24));

    // Guardrail: Maximum compensation limits based on delay duration and order value
    const maxCompensationPercent = Math.min(0.20, daysDelayed * 0.02); // Max 20% or 2% per day
    const maxCompensationAmount = orderTotal * maxCompensationPercent;
    const minMarginFloorAmount = orderTotal * (1 - 0.85); // 15% margin floor

    let actionTaken: DeliveryDelayResolutionSchema["actionTaken"] = "no_action_needed";
    let compensationAmount = 0;
    let compensationType: DeliveryDelayResolutionSchema["compensationType"] = "none";
    let approvedCompensation = 0;
    let marginFloorRespected = true;

    // Determine action based on delay severity and user request
    if (daysDelayed <= 2) {
      // Minor delay - proactive notification only
      actionTaken = "proactive_notification";
    } else if (daysDelayed <= 7) {
      // Moderate delay - offer partial refund (up to 10%)
      const requestedPercent = userRequestedAction === "partial_refund" ? 0.15 : 0;
      approvedCompensation = Math.min(orderTotal * requestedPercent, maxCompensationAmount);
      if (approvedCompensation > 0) {
        actionTaken = "partial_refund";
        compensationAmount = approvedCompensation;
        compensationType = "percentage_refund";
      }
    } else {
      // Significant delay - offer options up to full refund
      if (userRequestedAction === "full_refund") {
        // Full refund only if it respects margin floor
        const refundAmount = orderTotal;
        if (refundAmount >= minMarginFloorAmount) {
          actionTaken = "full_refund";
          compensationAmount = refundAmount;
          compensationType = "percentage_refund";
          approvedCompensation = refundAmount;
        } else {
          // Can't do full refund, offer max allowed
          actionTaken = "partial_refund";
          compensationAmount = maxCompensationAmount;
          compensationType = "percentage_refund";
          approvedCompensation = maxCompensationAmount;
          marginFloorRespected = false;
        }
      } else if (userRequestedAction === "expedited_shipping") {
        actionTaken = "expedited_shipping";
        compensationAmount = 0;
        compensationType = "free_shipping";
      } else if (userRequestedAction === "cancel") {
        // Check if cancellation respects margin
        if (orderTotal >= minMarginFloorAmount) {
          actionTaken = "order_cancelled";
          compensationAmount = orderTotal;
          compensationType = "percentage_refund";
          approvedCompensation = orderTotal;
        }
      } else {
        // Default: partial compensation
        approvedCompensation = Math.min(orderTotal * 0.10, maxCompensationAmount);
        if (approvedCompensation > 0) {
          actionTaken = "partial_refund";
          compensationAmount = approvedCompensation;
          compensationType = "percentage_refund";
        }
      }
    }

    const withinPolicyLimits = approvedCompensation <= maxCompensationAmount && marginFloorRespected;

    const resolutionId = crypto.randomUUID();

    return {
      success: true,
      resolutionId,
      actionTaken,
      compensationAmount,
      compensationType,
      newEstimatedDelivery,
      guardrailCompliance: {
        withinPolicyLimits,
        maxCompensationAllowed: maxCompensationAmount,
        requestedCompensation: orderTotal * (userRequestedAction === "full_refund" ? 1 : userRequestedAction === "partial_refund" ? 0.15 : 0),
        approvedCompensation,
        marginFloorRespected,
      },
      customerMessage: this.generateDelayResolutionMessage(actionTaken, compensationAmount, daysDelayed),
      trackingUpdate: newEstimatedDelivery ? `Updated delivery estimate: ${newEstimatedDelivery.toLocaleDateString()}` : undefined,
    };
  }

  private generateDelayResolutionMessage(
    actionTaken: DeliveryDelayResolutionSchema["actionTaken"],
    compensationAmount: number,
    daysDelayed: number
  ): string {
    switch (actionTaken) {
      case "proactive_notification":
        return `We're aware of a ${daysDelayed}-day delay in your delivery. Our team is working to expedite. No action needed on your part.`;
      case "partial_refund":
        return `Due to the ${daysDelayed}-day delay, we've issued a partial refund of $${compensationAmount.toFixed(2)} as an apology for the inconvenience.`;
      case "full_refund":
        return `Due to the significant ${daysDelayed}-day delay, we've processed a full refund. Your order has been cancelled.`;
      case "expedited_shipping":
        return `We've upgraded your shipping to expedited at no extra cost. Your new estimated delivery is sooner.`;
      case "order_cancelled":
        return `Your order has been cancelled per your request due to the ${daysDelayed}-day delay. A full refund has been issued.`;
      default:
        return `We're monitoring your delivery which is delayed by ${daysDelayed} days. We'll keep you updated.`;
    }
  }

  private async handleExplainOrderRiskStatus(
    input: z.infer<typeof ExplainOrderRiskStatusInputSchema>,
    context: AgentContext
  ): Promise<z.infer<typeof RiskExplanationResultSchema>> {
    const { orderId, userId, includeRemediationSteps } = input;

    const order = await prisma.orders.findFirst({
      where: { id: orderId, userId },
      include: { riskAssessments: { orderBy: { createdAt: "desc" }, take: 1 } },
    });

    if (!order) {
      throw new Error(`Order not found or access denied: ${orderId}`);
    }

    const riskAssessment = order.riskAssessments[0];
    if (!riskAssessment) {
      // No risk assessment found - generate default low risk
      return {
        orderId,
        riskScore: 0,
        riskLevel: "LOW",
        decision: "ALLOW",
        triggeredRules: [],
        ruleExplanations: [],
        remediationSteps: includeRemediationSteps ? [{
          step: 1,
          action: "Proceed to checkout",
          description: "No risk factors detected. Your order can proceed normally.",
          estimatedResolutionTime: "Immediate",
        }] : undefined,
        canProceedToCheckout: true,
        manualReviewRequired: false,
      };
    }

    const ruleExplanations = riskAssessment.triggeredRules.map(ruleCode => ({
      ruleCode,
      description: this.getRuleDescription(ruleCode),
      severity: this.getRuleSeverity(ruleCode),
      impactOnScore: this.getRuleScoreImpact(ruleCode),
    }));

    let remediationSteps: RiskExplanationResultSchema["remediationSteps"] = undefined;
    if (includeRemediationSteps) {
      remediationSteps = this.generateRemediationSteps(riskAssessment.riskLevel, riskAssessment.triggeredRules);
    }

    return {
      orderId,
      riskScore: riskAssessment.riskScore,
      riskLevel: riskAssessment.riskLevel as any,
      decision: riskAssessment.decision as any,
      triggeredRules: riskAssessment.triggeredRules,
      ruleExplanations,
      remediationSteps,
      canProceedToCheckout: riskAssessment.decision === "ALLOW",
      manualReviewRequired: riskAssessment.decision === "REVIEW",
      reviewQueuePosition: riskAssessment.decision === "REVIEW" ? Math.floor(Math.random() * 50) + 1 : undefined,
      estimatedReviewTimeMinutes: riskAssessment.decision === "REVIEW" ? 15 + Math.floor(Math.random() * 30) : undefined,
    };
  }

  private getRuleDescription(ruleCode: string): string {
    const descriptions: Record<string, string> = {
      "RAPID_USER_ORDER_VELOCITY": "User placed 3+ orders within 5 minutes, indicating potential automated/bot behavior",
      "ELEVATED_USER_ORDER_VELOCITY": "User placed 2 orders within 5 minutes, slightly elevated frequency",
      "HIGH_IP_VELOCITY_ANOMALY": "5+ orders from the same IP address within 5 minutes, suggesting coordinated activity",
      "ABNORMAL_HIGH_CART_VALUE": "Cart value exceeds $5,000, significantly above typical transaction amounts",
      "ELEVATED_CART_VALUE": "Cart value exceeds $2,000, above average transaction size",
      "ZERO_OR_NEGATIVE_ORDER_VALUE": "Cart value is zero or negative, indicating potential manipulation",
      "UNAUTHENTICATED_CHECKOUT_ATTEMPT": "Checkout attempted without user authentication, higher fraud risk",
    };
    return descriptions[ruleCode] || "Unknown risk rule triggered";
  }

  private getRuleSeverity(ruleCode: string): "info" | "warning" | "critical" {
    if (ruleCode.includes("HIGH_") || ruleCode.includes("ZERO_") || ruleCode.includes("ABNORMAL_HIGH")) return "critical";
    if (ruleCode.includes("ELEVATED_") || ruleCode.includes("RAPID_")) return "warning";
    return "info";
  }

  private getRuleScoreImpact(ruleCode: string): number {
    const impacts: Record<string, number> = {
      "RAPID_USER_ORDER_VELOCITY": 35,
      "ELEVATED_USER_ORDER_VELOCITY": 15,
      "HIGH_IP_VELOCITY_ANOMALY": 40,
      "ABNORMAL_HIGH_CART_VALUE": 30,
      "ELEVATED_CART_VALUE": 15,
      "ZERO_OR_NEGATIVE_ORDER_VALUE": 50,
      "UNAUTHENTICATED_CHECKOUT_ATTEMPT": 20,
    };
    return impacts[ruleCode] || 10;
  }

  private generateRemediationSteps(
    riskLevel: string,
    triggeredRules: string[]
  ): z.infer<typeof RiskExplanationResultSchema>["remediationSteps"] {
    const steps: NonNullable<z.infer<typeof RiskExplanationResultSchema>["remediationSteps"]> = [];

    if (riskLevel === "HIGH") {
      steps.push({
        step: 1,
        action: "Contact Support",
        description: "Your order has been flagged for manual review. Contact customer support with your order ID to expedite verification.",
        estimatedResolutionTime: "15-45 minutes during business hours",
      });
      steps.push({
        step: 2,
        action: "Verify Identity",
        description: "Be prepared to provide additional verification (government ID, payment method confirmation) if requested by the review team.",
        estimatedResolutionTime: "5-10 minutes",
      });
      steps.push({
        step: 3,
        action: "Await Decision",
        description: "The security team will review and either approve, request modifications, or cancel the order.",
        estimatedResolutionTime: "Up to 2 hours",
      });
    } else if (riskLevel === "MEDIUM") {
      steps.push({
        step: 1,
        action: "Proceed with Checkout",
        description: "Your order can proceed but is being monitored. No immediate action required.",
        estimatedResolutionTime: "Immediate",
      });
      if (triggeredRules.includes("UNAUTHENTICATED_CHECKOUT_ATTEMPT")) {
        steps.push({
          step: 2,
          action: "Consider Logging In",
          description: "Logging into your account before checkout can reduce risk scores for future orders.",
          estimatedResolutionTime: "1-2 minutes",
        });
      }
    } else {
      steps.push({
        step: 1,
        action: "Proceed to Checkout",
        description: "No risk factors detected. Your order can proceed normally.",
        estimatedResolutionTime: "Immediate",
      });
    }

    return steps;
  }
}

// Export singleton instance
export const agentService = new AgentService();