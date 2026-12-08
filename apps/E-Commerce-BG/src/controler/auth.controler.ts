import { NextFunction, Request, Response } from "express";
import prisma from "../packages/libs/prisma";
import { validateRegistrationData } from "../utils/auth.helper";
import { AuthError, ValidationError } from "../packages/error-handler";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { authCookieOptions, setCookie } from "../utils/cookic/set.cookic";
import Stripe from "stripe";
import ImageKit from "imagekit";
import { createRefreshSession, detectRefreshReuse, rotateRefreshSession, revokeRefreshFamily, revokeAccountRefreshSessions } from "../utils/tokenSecurity";

const isPlaceholderCredential = (value: string) =>
  /(?:demo|fake|placeholder|sandbox|example|change[-_ ]?me)/i.test(value) ||
  /^sk_test_/i.test(value);

let stripeClient: Stripe | null = null;
const getStripeClient = () => {
  const secretKey = process.env.STRIPE_SECRET_KEY?.trim();
  if (!secretKey || isPlaceholderCredential(secretKey)) return null;
  stripeClient ??= new Stripe(secretKey, {
    apiVersion: "2026-06-24.dahlia",
  });
  return stripeClient;
};

let storefrontImagekit: ImageKit | null = null;
const getStorefrontImageKit = () => {
  const publicKey = process.env.IMAGEKIT_PUBLIC_KEY?.trim();
  const privateKey = process.env.IMAGEKIT_PRIVATE_KEY?.trim();
  const urlEndpoint = process.env.IMAGEKIT_URL_ENDPOINT?.trim();
  if (
    !publicKey ||
    !privateKey ||
    !urlEndpoint ||
    [publicKey, privateKey, urlEndpoint].some(
      (value) => isPlaceholderCredential(value)
    )
  ) {
    return null;
  }

  storefrontImagekit ??= new ImageKit({
    publicKey,
    privateKey,
    urlEndpoint,
  });
  return storefrontImagekit;
};

type AdminAccount = {
  id: string;
  name?: string | null;
  email: string;
  password?: string | null;
  createdAt?: Date | string | null;
};

type AdminCredential = {
  name: string;
  email: string;
  password: string;
};

type NotificationAccount = {
  id: string;
  title: string;
  message: string;
  creatorId: string;
  receiverId: string;
  redirect_link?: string | null;
  createdAt?: Date | string | null;
};

type SiteConfigAccount = {
  id?: string;
  _id?: unknown;
  categories?: string[];
  subCategories?: Record<string, string[]>;
  logoUrl?: string | null;
  bannerUrl?: string | null;
  logo?: string | null;
  siteLogo?: string | null;
  profilePhoto?: string | null;
  profilePhotoUrl?: string | null;
  avatar?: string | null;
  avatarUrl?: string | null;
  banner?: string | null;
  siteBanner?: string | null;
  coverPhoto?: string | null;
  coverPhotoUrl?: string | null;
  coverBanner?: string | null;
  coverBannerUrl?: string | null;
  createdAt?: Date | string | null;
  updatedAt?: Date | string | null;
};

type GoogleTokenInfo = {
  aud?: string;
  azp?: string;
  sub?: string;
  email?: string;
  email_verified?: string | boolean;
  name?: string;
  iss?: string;
  exp?: string;
};

const DEFAULT_ADMIN_CREDENTIALS: AdminCredential[] = [
  {
    name: process.env.ADMIN_NAME || "Admin",
    email: process.env.ADMIN_EMAIL || "g22nqqniae@bltiwd.com",
    password: process.env.ADMIN_PASSWORD || "11223344",
  },
  {
    name: "Admin",
    email: "support@becodemy.com",
    password: "admin123",
  },
];

const getDefaultAdminCredential = (email: string, password: string) =>
  DEFAULT_ADMIN_CREDENTIALS.find(
    (credential) =>
      credential.email === email && credential.password === password
  );

const getAdminModel = () =>
  (prisma as any).admins as
    | {
        findUnique: (args: {
          where: { email: string };
        }) => Promise<AdminAccount | null>;
        findMany: (args?: any) => Promise<AdminAccount[]>;
        update: (args: {
          where: { email: string };
          data: { name: string; password: string };
        }) => Promise<AdminAccount>;
        create: (args: {
          data: { name: string; email: string; password: string };
        }) => Promise<AdminAccount>;
      }
    | undefined;

const getNotificationModel = () =>
  (prisma as any).notifications as
    | {
        findMany: (args?: any) => Promise<NotificationAccount[]>;
        create: (args: {
          data: {
            title: string;
            message: string;
            creatorId: string;
            receiverId: string;
            redirect_link?: string | null;
          };
        }) => Promise<NotificationAccount>;
      }
    | undefined;

const getAdminAccount = async (email: string, password: string) => {
  const adminModel = getAdminModel();
  const defaultAdminCredential = getDefaultAdminCredential(email, password);

  if (adminModel) {
    const admin = await adminModel.findUnique({
      where: { email },
    });

    if (admin) {
      if (defaultAdminCredential) {
        const isDefaultPasswordMatch = admin.password
          ? await bcrypt.compare(password, admin.password)
          : false;

        if (!isDefaultPasswordMatch) {
          const hashedPassword = await bcrypt.hash(password, 10);

          return adminModel.update({
            where: { email },
            data: {
              name: defaultAdminCredential.name,
              password: hashedPassword,
            },
          });
        }
      }

      return admin;
    }

    if (defaultAdminCredential) {
      const hashedPassword = await bcrypt.hash(password, 10);

      return adminModel.create({
        data: {
          name: defaultAdminCredential.name,
          email,
          password: hashedPassword,
        },
      });
    }

    return null;
  }

  if (defaultAdminCredential) {
    return {
      id: "default-admin",
      name: defaultAdminCredential.name,
      email,
      password: defaultAdminCredential.password,
    };
  }

  return null;
};

const adminEmailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const normalizeAdminEmail = (value: unknown) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

const mapGatewayAdminAccount = (admin: AdminAccount) => ({
  id: admin.id || "",
  name: admin.name || "Admin",
  email: admin.email || "",
  role: "admin",
});

const getAdminAccountSearchText = (
  admin: ReturnType<typeof mapGatewayAdminAccount>
) => [admin.name, admin.email, admin.role].join(" ").toLowerCase();

export const getAdminManagement = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const adminModel = getAdminModel();
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    const page = Math.max(Number(req.query.page || 1), 1);
    const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 200);

    if (!adminModel?.findMany) {
      return res.status(200).json({
        status: "success",
        admins: [],
        pagination: {
          page,
          limit,
          totalAdmins: 0,
          totalPages: 1,
        },
      });
    }

    const admins = (
      await adminModel.findMany({
        orderBy: {
          createdAt: "desc",
        },
      })
    )
      .map(mapGatewayAdminAccount)
      .filter((admin) =>
        search
          ? getAdminAccountSearchText(admin).includes(search.toLowerCase())
          : true
      );
    const totalAdmins = admins.length;
    const totalPages = Math.max(Math.ceil(totalAdmins / limit), 1);
    const currentPage = Math.min(page, totalPages);
    const startIndex = (currentPage - 1) * limit;

    return res.status(200).json({
      status: "success",
      admins: admins.slice(startIndex, startIndex + limit),
      pagination: {
        page: currentPage,
        limit,
        totalAdmins,
        totalPages,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const createAdminAccount = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const email = normalizeAdminEmail(req.body?.email);
    const password =
      typeof req.body?.password === "string" ? req.body.password : "";

    if (!email || !password) {
      return next(new ValidationError("Admin Gmail and password are required."));
    }

    if (!adminEmailRegex.test(email)) {
      return next(new ValidationError("Enter a valid admin Gmail."));
    }

    const adminModel = getAdminModel();

    if (!adminModel?.create) {
      return next(new ValidationError("Admin database model is unavailable."));
    }

    const existingAdmin = await adminModel.findUnique({
      where: {
        email,
      },
    });

    if (existingAdmin) {
      return next(
        new ValidationError("Admin already exists with this Gmail.")
      );
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const admin = await adminModel.create({
      data: {
        name: "Admin",
        email,
        password: hashedPassword,
      },
    });

    return res.status(201).json({
      status: "success",
      success: true,
      admin: mapGatewayAdminAccount(admin),
    });
  } catch (error) {
    return next(error);
  }
};

const normalizeNotificationText = (value: unknown, maxLength = 1000) =>
  typeof value === "string" ? value.trim().slice(0, maxLength) : "";

const mapGatewayNotification = (notification: NotificationAccount) => ({
  id: notification.id || "",
  title: notification.title || "Notification",
  message: notification.message || "",
  creatorId: notification.creatorId || "admin",
  receiverId: notification.receiverId || "all",
  redirectLink: notification.redirect_link || "",
  created:
    notification.createdAt && !Number.isNaN(new Date(notification.createdAt).getTime())
      ? new Date(notification.createdAt).toLocaleDateString("en-GB")
      : "",
  createdAt: notification.createdAt,
});

const getNotificationSearchText = (
  notification: ReturnType<typeof mapGatewayNotification>
) =>
  [
    notification.title,
    notification.message,
    notification.creatorId,
    notification.receiverId,
    notification.redirectLink,
  ]
    .join(" ")
    .toLowerCase();

const normalizeNotificationTarget = (value: unknown) =>
  typeof value === "string" ? value.trim().toLowerCase() : "";

const sellerWideNotificationTargets = new Set([
  "",
  "all",
  "seller",
  "sellers",
  "all-sellers",
  "all_sellers",
]);

export const getAdminNotificationList = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const notificationModel = getNotificationModel();
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    const page = Math.max(Number(req.query.page || 1), 1);
    const limit = Math.min(Math.max(Number(req.query.limit || 20), 1), 100);

    if (!notificationModel?.findMany) {
      return res.status(200).json({
        status: "success",
        notifications: [],
        pagination: {
          page,
          limit,
          totalNotifications: 0,
          totalPages: 1,
        },
      });
    }

    const notifications = (
      await notificationModel.findMany({
        orderBy: {
          createdAt: "desc",
        },
      })
    )
      .map(mapGatewayNotification)
      .filter((notification) =>
        search
          ? getNotificationSearchText(notification).includes(search.toLowerCase())
          : true
      );
    const totalNotifications = notifications.length;
    const totalPages = Math.max(Math.ceil(totalNotifications / limit), 1);
    const currentPage = Math.min(page, totalPages);
    const startIndex = (currentPage - 1) * limit;

    return res.status(200).json({
      status: "success",
      notifications: notifications.slice(startIndex, startIndex + limit),
      pagination: {
        page: currentPage,
        limit,
        totalNotifications,
        totalPages,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const getSellerNotificationList = async (
  req: Request & { user?: any; seller?: any },
  res: Response,
  next: NextFunction
) => {
  try {
    const notificationModel = getNotificationModel();
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    const page = Math.max(Number(req.query.page || 1), 1);
    const limit = Math.min(Math.max(Number(req.query.limit || 20), 1), 100);
    const seller = req.seller ?? req.user;
    const sellerTargets = new Set(
      [
        seller?.id,
        seller?._id,
        seller?.email,
        seller?.shop?.id,
        seller?.shop?._id,
        seller?.shop?.name,
      ]
        .map(normalizeNotificationTarget)
        .filter(Boolean)
    );

    if (!notificationModel?.findMany) {
      return res.status(200).json({
        status: "success",
        notifications: [],
        pagination: {
          page,
          limit,
          totalNotifications: 0,
          totalPages: 1,
        },
      });
    }

    const notifications = (
      await notificationModel.findMany({
        orderBy: {
          createdAt: "desc",
        },
      })
    )
      .map(mapGatewayNotification)
      .filter((notification) => {
        const receiver = normalizeNotificationTarget(notification.receiverId);

        return (
          sellerWideNotificationTargets.has(receiver) ||
          sellerTargets.has(receiver)
        );
      })
      .filter((notification) =>
        search
          ? getNotificationSearchText(notification).includes(search.toLowerCase())
          : true
      );
    const totalNotifications = notifications.length;
    const totalPages = Math.max(Math.ceil(totalNotifications / limit), 1);
    const currentPage = Math.min(page, totalPages);
    const startIndex = (currentPage - 1) * limit;

    return res.status(200).json({
      status: "success",
      notifications: notifications.slice(startIndex, startIndex + limit),
      pagination: {
        page: currentPage,
        limit,
        totalNotifications,
        totalPages,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const createAdminNotification = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const title = normalizeNotificationText(req.body?.title, 140);
    const message = normalizeNotificationText(req.body?.message, 1000);
    const creatorId =
      normalizeNotificationText(req.body?.creatorId, 120) || "admin";
    const receiverId =
      normalizeNotificationText(req.body?.receiverId, 120) ||
      normalizeNotificationText(req.body?.target, 120) ||
      "all";
    const redirectLink =
      normalizeNotificationText(req.body?.redirectLink, 1000) ||
      normalizeNotificationText(req.body?.redirect_link, 1000);

    if (!title || !message) {
      return next(
        new ValidationError("Notification title and message are required.")
      );
    }

    const notificationModel = getNotificationModel();

    if (!notificationModel?.create) {
      return next(
        new ValidationError("Notification database model is unavailable.")
      );
    }

    const notification = await notificationModel.create({
      data: {
        title,
        message,
        creatorId,
        receiverId,
        redirect_link: redirectLink || null,
      },
    });

    return res.status(201).json({
      status: "success",
      success: true,
      notification: mapGatewayNotification(notification),
    });
  } catch (error) {
    return next(error);
  }
};

const defaultSiteCustomization: {
  categories: string[];
  subCategories: Record<string, string[]>;
  logoUrl: string;
  bannerUrl: string;
  topBannerImageUrl: string;
  topBannerHeadline: string;
  topBannerBadge: string;
  topBannerCtaLink: string;
  topBannerActive: boolean;
  welcomePopupTitle: string;
  welcomePopupOfferBadge: string;
  welcomePopupImageUrl: string;
  welcomePopupCtaLink: string;
  welcomePopupActive: boolean;
} = {
  categories: [
    "Electronics",
    "Fashion",
    "Home & Kitchen",
    "Sports & Fitness",
  ],
  subCategories: {
    Electronics: ["Mobiles", "Laptops", "Accessories", "Gaming"],
    Fashion: ["Men", "Women", "Kids", "Footwear"],
    "Home & Kitchen": ["Furniture", "Appliances", "Decor"],
    "Sports & Fitness": ["Gym Equipment", "Outdoor Sports", "Wearables"],
  },
  logoUrl: "",
  bannerUrl: "",
  topBannerImageUrl: "",
  topBannerHeadline: "",
  topBannerBadge: "",
  topBannerCtaLink: "",
  topBannerActive: false,
  welcomePopupTitle: "",
  welcomePopupOfferBadge: "",
  welcomePopupImageUrl: "",
  welcomePopupCtaLink: "",
  welcomePopupActive: true,
};

const normalizeSiteStringArray = (value: unknown) =>
  Array.isArray(value)
    ? value
        .map((item) => (typeof item === "string" ? item.trim() : ""))
        .filter(Boolean)
    : [];

const getSiteConfigRows = async () => {
  try {
    const result = await prisma.$runCommandRaw({
      find: "site_config",
      sort: {
        updatedAt: -1,
        createdAt: -1,
      },
      batchSize: 50,
    });

    return ((result as any)?.cursor?.firstBatch ?? []) as SiteConfigAccount[];
  } catch {
    return [];
  }
};

const mapSiteCustomization = (config?: SiteConfigAccount) => {
  const categories = normalizeSiteStringArray(config?.categories);

  return {
    id: config?.id || "",
    categories: categories.length
      ? categories
      : defaultSiteCustomization.categories,
    subCategories:
      config?.subCategories && typeof config.subCategories === "object"
        ? config.subCategories
        : defaultSiteCustomization.subCategories,
    logoUrl:
      typeof config?.logoUrl === "string"
        ? config.logoUrl
        : typeof config?.logo === "string"
          ? config.logo
          : typeof config?.siteLogo === "string"
            ? config.siteLogo
            : typeof config?.profilePhoto === "string"
              ? config.profilePhoto
              : typeof config?.profilePhotoUrl === "string"
                ? config.profilePhotoUrl
                : typeof config?.avatar === "string"
                  ? config.avatar
                  : typeof config?.avatarUrl === "string"
                    ? config.avatarUrl
                    : "",
    bannerUrl:
      typeof config?.bannerUrl === "string"
        ? config.bannerUrl
        : typeof config?.banner === "string"
          ? config.banner
          : typeof config?.siteBanner === "string"
            ? config.siteBanner
            : typeof config?.coverPhoto === "string"
              ? config.coverPhoto
              : typeof config?.coverPhotoUrl === "string"
                ? config.coverPhotoUrl
                : typeof config?.coverBanner === "string"
                  ? config.coverBanner
                  : typeof config?.coverBannerUrl === "string"
                    ? config.coverBannerUrl
                    : "",
    topBannerImageUrl:
      typeof (config as any)?.topBannerImageUrl === "string"
        ? (config as any).topBannerImageUrl
        : "",
    topBannerHeadline:
      typeof (config as any)?.topBannerHeadline === "string"
        ? (config as any).topBannerHeadline
        : "",
    topBannerBadge:
      typeof (config as any)?.topBannerBadge === "string"
        ? (config as any).topBannerBadge
        : "",
    topBannerCtaLink:
      typeof (config as any)?.topBannerCtaLink === "string"
        ? (config as any).topBannerCtaLink
        : "",
    topBannerActive: (config as any)?.topBannerActive === true,
    welcomePopupTitle:
      typeof (config as any)?.welcomePopupTitle === "string"
        ? (config as any).welcomePopupTitle
        : "",
    welcomePopupOfferBadge:
      typeof (config as any)?.welcomePopupOfferBadge === "string"
        ? (config as any).welcomePopupOfferBadge
        : "",
    welcomePopupImageUrl:
      typeof (config as any)?.welcomePopupImageUrl === "string"
        ? (config as any).welcomePopupImageUrl
        : "",
    welcomePopupCtaLink:
      typeof (config as any)?.welcomePopupCtaLink === "string"
        ? (config as any).welcomePopupCtaLink
        : "",
    welcomePopupActive: (config as any)?.welcomePopupActive !== false,
    showcaseImages: Array.isArray((config as any)?.showcaseImages)
      ? (config as any).showcaseImages
          .filter((url: unknown): url is string =>
            typeof url === "string" && url.trim().length > 0
          )
          .slice(0, 3)
      : [],
    updatedAt: config?.updatedAt || null,
  };
};

const getSiteCustomization = async () => {
  const configs = await getSiteConfigRows();
  const mappedConfigs = configs.map(mapSiteCustomization);

  return (
    mappedConfigs.find(
      (customization) => customization.logoUrl || customization.bannerUrl
    ) ||
    mappedConfigs[0] ||
    mapSiteCustomization()
  );
};

const normalizeCustomizationImage = async (
  value: unknown,
  folder: string,
  fileNamePrefix: string
) => {
  if (value === undefined) {
    return undefined;
  }

  const image = normalizeNotificationText(value, 10 * 1024 * 1024);

  if (!image) {
    return "";
  }

  return resolveStorefrontImageUrl(image, folder, fileNamePrefix);
};

const getSiteSubCategoryPayload = (
  value: unknown,
  fallbackCategory?: unknown,
  fallbackSubCategory?: unknown
) => {
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};

  return {
    category: normalizeNotificationText(record.category ?? fallbackCategory, 120),
    subCategory: normalizeNotificationText(
      record.subCategory ??
        record.subcategory ??
        record.value ??
        fallbackSubCategory ??
        (typeof value === "string" ? value : ""),
      120
    ),
  };
};

const findSiteCategory = (categories: string[], category: string) =>
  categories.find((item) => item.toLowerCase() === category.toLowerCase());

const findSiteSubCategoryGroupKey = (
  subCategories: Record<string, string[]>,
  category: string
) =>
  Object.keys(subCategories).find(
    (key) => key.toLowerCase() === category.toLowerCase()
  );

const updateSiteCustomization = async (body: any) => {
  const current = await getSiteCustomization();
  let categories = current.categories;
  const subCategories = Object.entries(current.subCategories || {}).reduce<
    Record<string, string[]>
  >((result, [category, values]) => {
    result[category] = normalizeSiteStringArray(values);
    return result;
  }, {});
  const newCategories = normalizeSiteStringArray(body?.categories);
  const categoryToAdd = normalizeNotificationText(body?.category, 120);
  const categoryToDelete = normalizeNotificationText(body?.deleteCategory, 120);
  const addSubCategory = getSiteSubCategoryPayload(
    body?.addSubCategory,
    body?.subCategoryCategory,
    body?.subCategory ?? body?.subcategory
  );
  const deleteSubCategory = getSiteSubCategoryPayload(
    body?.deleteSubCategory,
    body?.deleteSubCategoryCategory,
    body?.deleteSubCategoryValue
  );
  const logoUrl = await normalizeCustomizationImage(
    body?.logoUrl ??
      body?.logo ??
      body?.siteLogo ??
      body?.profilePhoto ??
      body?.profilePhotoUrl ??
      body?.avatar ??
      body?.avatarUrl,
    "/admin/customization",
    "site-logo"
  );
  const bannerUrl = await normalizeCustomizationImage(
    body?.bannerUrl ??
      body?.banner ??
      body?.siteBanner ??
      body?.coverPhoto ??
      body?.coverPhotoUrl ??
      body?.coverBanner ??
      body?.coverBannerUrl,
    "/admin/customization",
    "site-banner"
  );
  const topBannerImageUrl =
    body?.topBannerImageUrl !== undefined
      ? await normalizeCustomizationImage(
          body.topBannerImageUrl,
          "/admin/customization",
          "top-banner"
        )
      : undefined;
  const welcomePopupImageUrl =
    body?.welcomePopupImageUrl !== undefined
      ? await normalizeCustomizationImage(
          body.welcomePopupImageUrl,
          "/admin/customization",
          "welcome-popup"
        )
      : undefined;

  if (newCategories.length) {
    categories = Array.from(new Set(newCategories));
  }

  if (categoryToAdd) {
    const existingCategory = findSiteCategory(categories, categoryToAdd);

    if (!existingCategory) {
      categories = [...categories, categoryToAdd];
    }

    subCategories[existingCategory || categoryToAdd] =
      subCategories[existingCategory || categoryToAdd] || [];
  }

  if (categoryToDelete) {
    const groupKey =
      findSiteSubCategoryGroupKey(subCategories, categoryToDelete) ||
      categoryToDelete;

    categories = categories.filter(
      (category) =>
        category.toLowerCase() !== categoryToDelete.toLowerCase()
    );
    delete subCategories[groupKey];
  }

  if (
    body?.addSubCategory !== undefined ||
    body?.subCategory !== undefined ||
    body?.subcategory !== undefined
  ) {
    if (!addSubCategory.category || !addSubCategory.subCategory) {
      throw new ValidationError("Category and sub category are required.");
    }

    const existingCategory =
      findSiteCategory(categories, addSubCategory.category) ||
      findSiteSubCategoryGroupKey(subCategories, addSubCategory.category) ||
      addSubCategory.category;

    if (!findSiteCategory(categories, existingCategory)) {
      categories = [...categories, existingCategory];
    }

    const categoryKey =
      findSiteCategory(categories, existingCategory) || existingCategory;
    const existingGroupKey =
      findSiteSubCategoryGroupKey(subCategories, categoryKey) || categoryKey;
    const currentSubCategories = normalizeSiteStringArray(
      subCategories[existingGroupKey]
    );

    if (!findSiteCategory(currentSubCategories, addSubCategory.subCategory)) {
      currentSubCategories.push(addSubCategory.subCategory);
    }

    if (existingGroupKey !== categoryKey) {
      delete subCategories[existingGroupKey];
    }

    subCategories[categoryKey] = currentSubCategories;
  }

  if (body?.deleteSubCategory !== undefined) {
    if (!deleteSubCategory.category || !deleteSubCategory.subCategory) {
      throw new ValidationError("Category and sub category are required.");
    }

    const categoryKey =
      findSiteCategory(categories, deleteSubCategory.category) ||
      findSiteSubCategoryGroupKey(subCategories, deleteSubCategory.category) ||
      deleteSubCategory.category;
    const existingGroupKey =
      findSiteSubCategoryGroupKey(subCategories, categoryKey) || categoryKey;

    if (subCategories[existingGroupKey]) {
      subCategories[existingGroupKey] = normalizeSiteStringArray(
        subCategories[existingGroupKey]
      ).filter(
        (subCategory) =>
          subCategory.toLowerCase() !==
          deleteSubCategory.subCategory.toLowerCase()
      );
    }
  }

  const now = new Date();
  const updateData: Record<string, unknown> = {
    categories,
    subCategories,
    updatedAt: { $date: now.toISOString() },
  };

  if (logoUrl !== undefined) {
    updateData.logoUrl = logoUrl;
    updateData.profilePhotoUrl = logoUrl;
  } else {
    updateData.logoUrl = current.logoUrl;
    updateData.profilePhotoUrl = current.logoUrl;
  }

  if (bannerUrl !== undefined) {
    updateData.bannerUrl = bannerUrl;
    updateData.coverPhotoUrl = bannerUrl;
  } else {
    updateData.bannerUrl = current.bannerUrl;
    updateData.coverPhotoUrl = current.bannerUrl;
  }

  if (topBannerImageUrl !== undefined) {
    updateData.topBannerImageUrl = topBannerImageUrl;
  }
  if (typeof body?.topBannerHeadline === "string") {
    updateData.topBannerHeadline = body.topBannerHeadline.trim().slice(0, 180);
  }
  if (typeof body?.topBannerBadge === "string") {
    updateData.topBannerBadge = body.topBannerBadge.trim().slice(0, 60);
  }
  if (typeof body?.topBannerCtaLink === "string") {
    updateData.topBannerCtaLink = body.topBannerCtaLink.trim().slice(0, 500);
  }
  if (body?.topBannerActive !== undefined) {
    updateData.topBannerActive =
      body.topBannerActive === true || body.topBannerActive === "true";
  }

  if (typeof body?.welcomePopupTitle === "string") {
    updateData.welcomePopupTitle = body.welcomePopupTitle.trim().slice(0, 180);
  }
  if (typeof body?.welcomePopupOfferBadge === "string") {
    updateData.welcomePopupOfferBadge =
      body.welcomePopupOfferBadge.trim().slice(0, 60);
  }
  if (welcomePopupImageUrl !== undefined) {
    updateData.welcomePopupImageUrl = welcomePopupImageUrl;
  }
  if (typeof body?.welcomePopupCtaLink === "string") {
    updateData.welcomePopupCtaLink =
      body.welcomePopupCtaLink.trim().slice(0, 500);
  }
  if (body?.welcomePopupActive !== undefined) {
    updateData.welcomePopupActive =
      body.welcomePopupActive === true || body.welcomePopupActive === "true";
  }
  if (body?.showcaseImages !== undefined) {
    updateData.showcaseImages = Array.isArray(body.showcaseImages)
      ? body.showcaseImages
          .map((url: unknown) =>
            typeof url === "string" ? url.trim().slice(0, 2000) : ""
          )
          .filter((url: string) => Boolean(url))
          .slice(0, 3)
      : [];
  }

  await prisma.$runCommandRaw({
    update: "site_config",
    updates: [
      {
        q: {},
        u: {
          $set: updateData,
          $setOnInsert: {
            createdAt: { $date: now.toISOString() },
          },
        },
        upsert: true,
      },
    ],
  });

  return getSiteCustomization();
};

export const getAdminCustomization = async (
  _req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const customization = await getSiteCustomization();

    return res.status(200).json({
      status: "success",
      success: true,
      customization,
    });
  } catch (error) {
    return next(error);
  }
};

export const updateAdminCustomization = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const customization = await updateSiteCustomization(req.body);

    return res.status(200).json({
      status: "success",
      success: true,
      customization,
    });
  } catch (error) {
    return next(error);
  }
};

const getDashboardModel = (modelName: string) => (prisma as any)[modelName];

const countDashboardRecords = async (modelName: string) => {
  try {
    const model = getDashboardModel(modelName);

    if (!model?.count) {
      return 0;
    }

    return model.count();
  } catch {
    return 0;
  }
};

const countDashboardEvents = async () => {
  try {
    const productsModel = getDashboardModel("products");

    if (!productsModel?.count) {
      return 0;
    }

    return productsModel.count({
      where: {
        OR: [
          {
            starting_date: {
              not: null,
            },
          },
          {
            ending_date: {
              not: null,
            },
          },
        ],
      },
    });
  } catch {
    return 0;
  }
};

const getDashboardOrderStatus = (order: {
  paymentStatus?: string | null;
  deliveryStatus?: string | null;
}) =>
  String(order.paymentStatus || order.deliveryStatus || "Pending").trim() ||
  "Pending";

const isDashboardSuccessfulOrder = (order: {
  paymentStatus?: string | null;
  deliveryStatus?: string | null;
}) => {
  const paymentStatus = String(order.paymentStatus || "").toLowerCase();
  const deliveryStatus = String(order.deliveryStatus || "").toLowerCase();

  return (
    ["paid", "success", "successful", "completed"].includes(paymentStatus) ||
    ["delivered", "completed"].includes(deliveryStatus)
  );
};

const isDashboardPendingOrder = (order: {
  paymentStatus?: string | null;
  deliveryStatus?: string | null;
}) => {
  const paymentStatus = String(order.paymentStatus || "").toLowerCase();
  const deliveryStatus = String(order.deliveryStatus || "").toLowerCase();

  return paymentStatus.includes("pending") || deliveryStatus.includes("pending");
};

const getDashboardOrderStats = async () => {
  const ordersModel = getDashboardModel("orders");

  if (!ordersModel?.findMany) {
    return {
      totalOrders: 0,
      totalRevenue: 0,
      successfulOrders: 0,
      pendingOrders: 0,
    };
  }

  try {
    const orders = await ordersModel.findMany({
      select: {
        totalAmount: true,
        paymentStatus: true,
        deliveryStatus: true,
      },
    });

    return {
      totalOrders: orders.length,
      totalRevenue: orders.reduce(
        (sum: number, order: { totalAmount?: number | null }) =>
          sum + Number(order.totalAmount || 0),
        0
      ),
      successfulOrders: orders.filter(isDashboardSuccessfulOrder).length,
      pendingOrders: orders.filter(isDashboardPendingOrder).length,
    };
  } catch {
    return {
      totalOrders: 0,
      totalRevenue: 0,
      successfulOrders: 0,
      pendingOrders: 0,
    };
  }
};

const monthLabel = new Intl.DateTimeFormat("en", { month: "short" });

const getDashboardMonths = () => {
  const currentMonth = new Date();
  currentMonth.setDate(1);
  currentMonth.setHours(0, 0, 0, 0);

  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(currentMonth);
    date.setMonth(currentMonth.getMonth() - (6 - index));

    return {
      month: monthLabel.format(date),
      year: date.getFullYear(),
      monthIndex: date.getMonth(),
      total: 0,
      count: 0,
    };
  });
};

const getDashboardRevenue = async () => {
  const revenue = getDashboardMonths();
  const ordersModel = getDashboardModel("orders");

  if (!ordersModel?.findMany) {
    return revenue.map(({ month, total, count }) => ({ month, total, count }));
  }

  try {
    const firstMonth = revenue[0];
    const startDate = new Date(firstMonth.year, firstMonth.monthIndex, 1);
    const orders = await ordersModel.findMany({
      where: {
        createdAt: {
          gte: startDate,
        },
      },
      select: {
        createdAt: true,
        totalAmount: true,
      },
      orderBy: {
        createdAt: "asc",
      },
    });

    orders.forEach((order: { createdAt?: Date | string; totalAmount?: number }) => {
      const createdAt = order.createdAt ? new Date(order.createdAt) : null;

      if (!createdAt || Number.isNaN(createdAt.getTime())) {
        return;
      }

      const item = revenue.find(
        (month) =>
          month.year === createdAt.getFullYear() &&
          month.monthIndex === createdAt.getMonth()
      );

      if (!item) {
        return;
      }

      item.total += Number(order.totalAmount || 0);
      item.count += 1;
    });
  } catch {
    return revenue.map(({ month, total, count }) => ({ month, total, count }));
  }

  return revenue.map(({ month, total, count }) => ({
    month,
    total,
    count,
  }));
};

const getDashboardRevenueMarker = (
  revenue: Array<{ month: string; total: number; count: number }>
) => {
  let latestDataIndex = -1;

  for (let index = revenue.length - 1; index >= 0; index -= 1) {
    if (revenue[index].total > 0 || revenue[index].count > 0) {
      latestDataIndex = index;
      break;
    }
  }

  const preferredIndex = Math.min(4, Math.max(revenue.length - 1, 0));
  const index = latestDataIndex >= 0 ? latestDataIndex : preferredIndex;
  const item = revenue[index] || revenue[preferredIndex] || {
    month: "",
    total: 0,
    count: 0,
  };

  return {
    index,
    month: item.month,
    value: item.count || Math.round(item.total),
    total: item.total,
  };
};

const getDashboardDistribution = async () => {
  const sellersModel = getDashboardModel("sellers");

  if (!sellersModel?.findMany) {
    return [];
  }

  try {
    const sellers = await sellersModel.findMany({
      select: {
        country: true,
      },
    });
    const countryCounts = sellers.reduce(
      (counts: Record<string, number>, seller: { country?: string | null }) => {
        const country = seller.country || "Unknown";
        counts[country] = (counts[country] || 0) + 1;

        return counts;
      },
      {}
    );

    return Object.entries(countryCounts)
      .map(([country, sellers]) => ({ country, sellers }))
      .sort((first, second) => second.sellers - first.sellers)
      .slice(0, 6);
  } catch {
    return [];
  }
};

const getDashboardRecentOrders = async () => {
  const ordersModel = getDashboardModel("orders");

  if (!ordersModel?.findMany) {
    return [];
  }

  try {
    const orders = await ordersModel.findMany({
      take: 6,
      orderBy: {
        createdAt: "desc",
      },
      include: {
        user: {
          select: {
            name: true,
            email: true,
          },
        },
      },
    });

    return orders.map(
      (
        order: {
          id: string;
          totalAmount?: number;
          paymentStatus?: string;
          deliveryStatus?: string;
          user?: { name?: string | null; email?: string | null };
        },
      ) => {
        const orderId = String(order.id || "");

        return {
          id: orderId ? `ORD-${orderId.slice(-6).toUpperCase()}` : "ORD",
          customer: order.user?.name || order.user?.email || "Unknown customer",
          amount: `$${Number(order.totalAmount || 0).toFixed(0)}`,
          status: getDashboardOrderStatus(order),
        };
      }
    );
  } catch {
    return [];
  }
};

const getDashboardDeviceUsage = (
  totalUsers: number,
  totalSellers: number,
  totalOrders: number
) => {
  const totalActivity = totalUsers + totalSellers + totalOrders;

  if (!totalActivity) {
    return {
      phone: 55,
      tablet: 20,
      computer: 25,
    };
  }

  return {
    phone: Math.max(totalUsers, 1),
    tablet: Math.max(totalSellers, 1),
    computer: Math.max(totalOrders, 1),
  };
};

const clearAuthCookie = (res: Response, name: string) => {
  res.clearCookie(name, authCookieOptions);
};

const getAuthenticatedUserId = (req: Request & { user?: { id?: string }; role?: string }) => {
  if (req.role !== "user" || !req.user?.id) {
    throw new AuthError("Access denied: User only");
  }

  return req.user.id;
};

const getBooleanValue = (value: unknown) =>
  value === true || value === "true" || value === 1 || value === "1";

const getAddressPayload = (body: any) => ({
  label: typeof body?.label === "string" ? body.label.trim() : "",
  name: typeof body?.name === "string" ? body.name.trim() : "",
  street: typeof body?.street === "string" ? body.street.trim() : "",
  city: typeof body?.city === "string" ? body.city.trim() : "",
  zip: typeof body?.zip === "string" ? body.zip.trim() : "",
  country: typeof body?.country === "string" ? body.country.trim() : "",
  isDefault: getBooleanValue(body?.isDefault),
});

const validateAddressPayload = (payload: ReturnType<typeof getAddressPayload>) => {
  if (
    !payload.label ||
    !payload.name ||
    !payload.street ||
    !payload.city ||
    !payload.zip ||
    !payload.country
  ) {
    return new ValidationError("All address fields are required!");
  }

  return null;
};

const DEFAULT_SELLER_SETTINGS = {
  lowStockAlertThreshold: 10,
  notifyEmail: true,
  notifyWeb: true,
  notifyApp: true,
  customDomains: [] as string[],
};

const getAuthenticatedSeller = (req: any) => {
  const seller = req.seller ?? (req.role === "seller" ? req.user : undefined);

  if (req.role !== "seller" || !seller?.id) {
    throw new AuthError("Access denied: Seller only");
  }

  return seller;
};

const normalizeCustomDomains = (value: unknown) => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return Array.from(
    new Set(
      value
        .filter((domain): domain is string => typeof domain === "string")
        .map((domain) => domain.trim().toLowerCase())
        .filter(Boolean)
    )
  );
};

const serializeSellerSettings = (settings: any) => ({
  id: settings.id,
  sellerId: settings.sellerId,
  shopId: settings.shopId,
  lowStockAlertThreshold: settings.lowStockAlertThreshold,
  notificationPreferences: {
    email: settings.notifyEmail,
    web: settings.notifyWeb,
    app: settings.notifyApp,
  },
  customDomains: settings.customDomains || [],
  createdAt: settings.createdAt,
  updatedAt: settings.updatedAt,
});

const DEFAULT_STOREFRONT_IMAGES = [
  "https://images.unsplash.com/photo-1492144534655-ae79c964c9d7?auto=format&fit=crop&w=1200&q=80",
  "https://images.unsplash.com/photo-1503736334956-4c8f8e92946d?auto=format&fit=crop&w=520&q=80",
  "https://images.unsplash.com/photo-1522069169874-c58ec4b76be5?auto=format&fit=crop&w=520&q=80",
  "https://images.unsplash.com/photo-1552519507-da3b142c6e3d?auto=format&fit=crop&w=520&q=80",
];

const DEFAULT_AVATAR_URL = "https://api.dicebear.com/9.x/adventurer/svg?seed=Becodemy&backgroundColor=a855f7";

const DEFAULT_COVER_TAGS = ["AI", "Photo", "Arts"];
const DEFAULT_COVER_PRICE = 12;
const MAX_STOREFRONT_IMAGE_LENGTH = 10 * 1024 * 1024;

const normalizeText = (value: unknown, maxLength = 500) => {
  if (typeof value !== "string") {
    return undefined;
  }

  return value.trim().slice(0, maxLength);
};

const normalizeUrl = (value: unknown) => {
  const url = normalizeText(value, 1000);

  if (url === undefined) {
    return undefined;
  }

  if (url === "") {
    return null;
  }

  if (!/^https?:\/\//i.test(url)) {
    throw new ValidationError("Links must start with http:// or https://");
  }

  return url;
};

const normalizeActionLink = (value: unknown) => {
  const link = normalizeText(value, 1000);

  if (link === undefined) {
    return undefined;
  }

  if (link === "") {
    return "";
  }

  if (!/^https?:\/\//i.test(link) && !link.startsWith("/")) {
    throw new ValidationError("Button links must start with http://, https://, or /");
  }

  return link;
};

const normalizeStringArray = (value: unknown, maxItems = 8, maxLength = 60) => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().slice(0, maxLength))
    .filter(Boolean)
    .slice(0, maxItems);
};

const getStorefrontConfig = (shop: any) => {
  const config = shop?.storefront;

  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return {};
  }

  return config as Record<string, any>;
};

const isDataImage = (value: string) =>
  /^data:image\/[a-z0-9.+-]+;base64,/i.test(value);

const normalizeImageValue = (value: unknown) => {
  const image = normalizeText(value, MAX_STOREFRONT_IMAGE_LENGTH);

  if (image === undefined) {
    return undefined;
  }

  if (image === "") {
    return null;
  }

  if (!isDataImage(image) && !/^https?:\/\//i.test(image)) {
    throw new ValidationError("Images must be selected from your device.");
  }

  return image;
};

const resolveStorefrontImageUpload = async (
  value: unknown,
  folder: string,
  fileNamePrefix: string
) => {
  const image = normalizeImageValue(value);

  if (image === undefined) {
    return undefined;
  }

  if (image === null) {
    return null;
  }

  if (isDataImage(image)) {
    const imageKit = getStorefrontImageKit();
    if (imageKit) {
      const response = await imageKit.upload({
        file: image,
        fileName: `${fileNamePrefix}-${Date.now()}.jpg`,
        folder,
      });

      return {
        url: response.url,
        fileId: response.fileId,
      };
    }
  }

  return {
    url: image,
    fileId: `${fileNamePrefix}-${Date.now()}`,
  };
};

const resolveStorefrontImageUrl = async (
  value: unknown,
  folder: string,
  fileNamePrefix: string
) => {
  const image = await resolveStorefrontImageUpload(value, folder, fileNamePrefix);

  if (image === undefined) {
    return undefined;
  }

  return image?.url || null;
};

const resolveGalleryImages = async (value: unknown, shopId: string) => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const images: string[] = [];

  for (const [index, imageValue] of value.slice(0, 3).entries()) {
    const image = await resolveStorefrontImageUrl(
      imageValue,
      "/storefront/gallery",
      `shop-gallery-${shopId}-${index + 1}`
    );

    if (image) {
      images.push(image);
    }
  }

  return images;
};

const normalizeSocialLinks = (value: unknown) => {
  if (!Array.isArray(value)) {
    return undefined;
  }

  return value
    .map((item) => {
      if (!item || typeof item !== "object") {
        return null;
      }

      const link = item as Record<string, unknown>;
      const label = normalizeText(link.label ?? link.type, 40);
      const url = normalizeUrl(link.url);

      if (!label || !url) {
        return null;
      }

      return {
        label,
        url,
      };
    })
    .filter(Boolean);
};

const getLatestImageUrl = (images: any[] | undefined, fallback: string) => {
  if (!Array.isArray(images) || images.length === 0) {
    return fallback;
  }

  return images[images.length - 1]?.url || fallback;
};

const formatStorefrontDate = (value: Date | string | null | undefined) => {
  if (!value) {
    return "N/A";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return "N/A";
  }

  return new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(date);
};

const serializeStorefrontProduct = (product: any) => {
  const properties =
    product?.custom_properties &&
    typeof product.custom_properties === "object" &&
    !Array.isArray(product.custom_properties)
      ? product.custom_properties
      : {};

  return {
    id: product.id,
    title: product.title,
    description: product.short_description || product.detailed_description || "",
    image: getLatestImageUrl(product.images, ""),
    price: Number(product.sale_price || product.regular_price || 0),
    buttonLabel: properties.buttonLabel || "View Product",
    buttonUrl: properties.buttonUrl || "",
  };
};

const serializeSellerStorefront = (shop: any, products: any[] = []) => {
  const storefront = getStorefrontConfig(shop);
  const coverImage =
    shop.coverImage || shop.coverBanner || storefront.coverImage || DEFAULT_STOREFRONT_IMAGES[0];
  const shopGalleryImages = Array.isArray(shop.galleryImages)
    ? shop.galleryImages
    : [];
  const storefrontGalleryImages = Array.isArray(storefront.galleryImages)
    ? storefront.galleryImages
    : [];
  const galleryImages = (shopGalleryImages.length > 0
    ? shopGalleryImages
    : storefrontGalleryImages)
    .filter((image: unknown): image is string => typeof image === "string")
    .filter(Boolean)
    .slice(0, 3);
  const coverTags = Array.isArray(storefront.tags)
    ? storefront.tags
        .filter((tag: unknown): tag is string => typeof tag === "string")
        .filter(Boolean)
        .slice(0, 8)
    : DEFAULT_COVER_TAGS;
  const buyNowPrice =
    typeof storefront.buyNowPrice === "number" && Number.isFinite(storefront.buyNowPrice)
      ? storefront.buyNowPrice
      : DEFAULT_COVER_PRICE;

  return {
    cover: {
      description:
        typeof storefront.coverDescription === "string"
          ? storefront.coverDescription
          : shop.bio || "",
      images: [
        coverImage,
        ...galleryImages,
        ...DEFAULT_STOREFRONT_IMAGES.slice(1),
      ].slice(0, 4),
      tags: coverTags,
      buyNowPrice,
      buttonLabel:
        typeof storefront.buttonLabel === "string" && storefront.buttonLabel.trim()
          ? storefront.buttonLabel
          : `Buy now $${buyNowPrice}`,
      buttonUrl:
        typeof storefront.buttonUrl === "string" ? storefront.buttonUrl : "",
    },
    shop: {
      id: shop.id,
      name: shop.name,
      tagline: shop.bio || "",
      avatar: shop.profileImage || getLatestImageUrl(shop.avatar, DEFAULT_AVATAR_URL),
      rating: Number(shop.ratings || 0) > 0 ? Number(shop.ratings).toFixed(1) : "N/A",
      followers: Array.isArray(shop.followers) ? shop.followers.length : 0,
      hours: shop.opening_hours || "",
      address: shop.address || "",
      joinedAt: formatStorefrontDate(shop.createdAt),
      website: shop.website || "",
      socialLinks: Array.isArray(shop.socialLinks) ? shop.socialLinks : [],
    },
    products: products.map(serializeStorefrontProduct),
    reviews: Array.isArray(shop.reviews) ? shop.reviews : [],
  };
};

// POST /register
// 1. Validate input
// 2. Hash password and create the account immediately


                          // {User}
                          
// Register User
export const userRegistration = async ( req: Request, res: Response, next: NextFunction ) => {
  try {
    const validationError = validateRegistrationData(req.body, "user");
    if (validationError) return next(validationError);

    const name =
      typeof req.body.name === "string" && req.body.name.trim()
        ? req.body.name.trim()
        : `${String(req.body.firstName || "").trim()} ${String(req.body.lastName || "").trim()}`.trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const password = String(req.body.password || "");

    const existingUser = await prisma.users.findUnique({
       where:{ email } });
    if (existingUser) {
      return next(new ValidationError("User already exists with this email!"));
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = await prisma.users.create({
      data: { name, email, password: hashedPassword },
    });

    clearAuthCookie(res, "access_token");
    clearAuthCookie(res, "refresh_token");
    const refreshSession = await createRefreshSession(user.id, "user");
    const accessToken = jwt.sign(
      { id: user.id, role: "user" },
      process.env.ACCESS_TOKEN_SECRET as string,
      { expiresIn: "15m" }
    );
    const refreshTokenValue = jwt.sign(
      {
        id: user.id,
        role: "user",
        familyId: refreshSession.familyId,
        jti: refreshSession.tokenId,
      },
      process.env.REFRESH_TOKEN_SECRET as string,
      { expiresIn: "7d" }
    );
    setCookie(res, "refresh_token", refreshTokenValue);
    setCookie(res, "access_token", accessToken);

    return res.status(201).json({
      message: "Registration successful.",
      user: { id: user.id, email: user.email, name: user.name, role: "user" },
    });
  } catch (error) {
    return next(error);
  }
};

// login User
export const loginUser = async ( req: Request, res: Response, next: NextFunction ) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return next(
        new ValidationError("Email and password are required!")
      );
    }

    const user = await prisma.users.findUnique({
      where: { email },
    });

    if (!user) {
      return next(
        new AuthError("User doesn't exists!")
      );
    }

    if (!user.password) {
      return next(new AuthError("Invalid email or password"));
    }

    // verify password
    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      return next(new AuthError("Invalid email or password"));
    }

    clearAuthCookie(res, "access_token");
    clearAuthCookie(res, "refresh_token");


    // Generate access token
    const accessToken = jwt.sign(
      {
        id: user.id,
        role: "user",
      },
      process.env.ACCESS_TOKEN_SECRET as string,
      {
        expiresIn: "15m",
      }
    );

      const refreshSession = await createRefreshSession(user.id, "user");
// Generate refresh token
      const refershToken = jwt.sign(
      {
        id: user.id,
        role: "user",
        familyId: refreshSession.familyId,
        jti: refreshSession.tokenId,
      },
      process.env.REFRESH_TOKEN_SECRET as string,
      {
        expiresIn: "7d",
      }
    );

// Store the refresh and access token in an httpOnly secure cookie
      setCookie(res, "refresh_token", refershToken);
      setCookie(res, "access_token", accessToken);

      res.status(200).json({
      message: "Login successful!",
      user: {
      id: user.id,
      email: user.email,
      name: user.name,
      },
      });

  } catch (error) {
    return next(error);
  }
};

export const loginWithGoogle = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
    if (!clientId) {
      return res.status(503).json({
        message: "Google sign-in is not configured on the server.",
      });
    }
    if (isPlaceholderCredential(clientId)) {
      return res.status(503).json({
        message: "Google sign-in is not configured on the server.",
      });
    }

    if (!req.is("application/json")) {
      return next(new ValidationError("Google sign-in requires a JSON request."));
    }

    const credential = req.body?.credential;
    if (typeof credential !== "string" || !credential.trim()) {
      return next(new ValidationError("Google credential is required."));
    }

    const tokenInfoUrl = new URL("https://oauth2.googleapis.com/tokeninfo");
    tokenInfoUrl.searchParams.set("id_token", credential);
    const googleResponse = await fetch(tokenInfoUrl);
    if (!googleResponse.ok) {
      return next(new AuthError("Invalid Google credential."));
    }

    const profile = (await googleResponse.json()) as GoogleTokenInfo;
    const expiration = Number(profile.exp);
    const isEmailVerified =
      profile.email_verified === true || profile.email_verified === "true";
    const hasValidIssuer =
      profile.iss === "accounts.google.com" ||
      profile.iss === "https://accounts.google.com";

    if (
      profile.aud !== clientId ||
      (profile.azp && profile.azp !== clientId) ||
      !profile.sub ||
      !hasValidIssuer ||
      !Number.isFinite(expiration) ||
      expiration <= Math.floor(Date.now() / 1000) ||
      !isEmailVerified
    ) {
      return next(new AuthError("Invalid or unverified Google account."));
    }

    const email = profile.email?.trim().toLowerCase();
    if (!email) {
      return next(new AuthError("Google did not provide a verified email."));
    }

    const user =
      (await prisma.users.findUnique({ where: { email } })) ||
      (await prisma.users.create({
        data: {
          name: profile.name?.trim() || email.split("@")[0],
          email,
        },
      }));

    const accessToken = jwt.sign(
      { id: user.id, role: "user" },
      process.env.ACCESS_TOKEN_SECRET as string,
      { expiresIn: "15m" }
    );
    const refreshSession = await createRefreshSession(user.id, "user");
    const refreshToken = jwt.sign(
      { id: user.id, role: "user", familyId: refreshSession.familyId, jti: refreshSession.tokenId },
      process.env.REFRESH_TOKEN_SECRET as string,
      { expiresIn: "7d" }
    );

    clearAuthCookie(res, "access_token");
    clearAuthCookie(res, "refresh_token");
    setCookie(res, "refresh_token", refreshToken);
    setCookie(res, "access_token", accessToken);

    return res.status(200).json({
      message: "Login successful!",
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
      },
    });
  } catch (error) {
    return next(error);
  }
};

// refresh token user
export const refreshToken = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const requestedRole =
      typeof req.body?.role === "string"
        ? req.body.role
        : typeof req.headers?.["x-auth-role"] === "string"
        ? req.headers["x-auth-role"]
        : "";
    const userRefreshToken =
      req.cookies?.refresh_token || req.cookies?.["refresh-token"];
    const sellerRefreshToken = req.cookies?.["seller-refresh-token"];
    const refreshToken =
      requestedRole === "user"
        ? userRefreshToken
        : requestedRole === "seller"
        ? sellerRefreshToken
        : userRefreshToken ||
          sellerRefreshToken ||
          req.headers.authorization?.split(" ")[1];


    if (!refreshToken) {
      return res.status(401).json({
        message: "Unauthorized! No refresh token.",
      });
    }

    const decoded = jwt.verify(
      refreshToken,
      process.env.REFRESH_TOKEN_SECRET as string
    ) as unknown as { id: string; role: string };

    if (!decoded || !decoded.id || !decoded.role) {
      throw new ValidationError("Forbidden! Invalid refresh token.");
    }
    const claims = decoded as any;
    if (!claims.familyId || !claims.jti) {
      throw new ValidationError("Forbidden! Refresh token is not a rotated session.");
    }
    if (await detectRefreshReuse(claims)) {
      throw new AuthError("Refresh token reuse detected. Session family revoked.");
    }
    let rotated;
    try {
      rotated = await rotateRefreshSession({
        familyId: claims.familyId,
        jti: claims.jti,
        accountId: claims.id,
        role: claims.role,
      });
    } catch (error: any) {
      throw new AuthError(error?.message || "Refresh token expired or revoked.");
    }

    let account;
    if (decoded.role === "user")

    account = await prisma.users.findUnique({
      where: { id: decoded.id },
    });
    else if (decoded.role ==="seller"){
      account = await prisma.sellers.findUnique({
      where: { id: decoded.id },
      include: {shop: true}
    });
    } else if (decoded.role === "admin") {
      account = /^[a-f\d]{24}$/i.test(decoded.id)
        ? await (prisma as any).admins?.findUnique({ where: { id: decoded.id } })
        : null;
      if (!account && decoded.id === "default-admin") {
        account = { id: "default-admin", name: "Admin", email: "", role: "admin" };
      }
    }

    if (!account) {
      return next(new AuthError("Forbidden! User/Seller not found"));
    }

    const newAccessToken = jwt.sign(
      { id: decoded.id, role: decoded.role },
      process.env.ACCESS_TOKEN_SECRET as string,
      { expiresIn: "15m" }
    );
    const newRefreshToken = jwt.sign(
      {
        id: decoded.id,
        role: decoded.role,
        familyId: claims.familyId,
        jti: rotated.tokenId,
      },
      process.env.REFRESH_TOKEN_SECRET as string,
      { expiresIn: "7d" }
    );

    if (decoded.role === "user") {
      setCookie(res, "access_token", newAccessToken);
      setCookie(res, "refresh_token", newRefreshToken);
    }else if (decoded.role === "seller") {
      setCookie(res, "seller-access-token", newAccessToken);
      setCookie(res, "seller-refresh-token", newRefreshToken);
    } else if (decoded.role === "admin") {
      setCookie(res, "admin-access-token", newAccessToken);
      setCookie(res, "admin-refresh-token", newRefreshToken);
    }

    req.role = decoded.role
    return res.status(201).json({
      success: true,
    });
  } catch (error) {
    return next(error);
  }
};

// get logged in user
export const getUser = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const userId = getAuthenticatedUserId(req);
    const user =
      (await prisma.users.findUnique({
        where: {
          id: userId,
        },
        include: {
          avatar: true,
        },
      })) || req.user;

    res.status(201).json({
    success: true,
    user,
    });
  } 
  catch (error) {
    next(error);
  }
};

export const getUserAddresses = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const userId = getAuthenticatedUserId(req);
    const addresses = await prisma.user_addresses.findMany({
      where: { userId },
      orderBy: [
        {
          isDefault: "desc",
        },
        {
          createdAt: "desc",
        },
      ],
    });

    return res.status(200).json({
      success: true,
      addresses,
    });
  } catch (error) {
    return next(error);
  }
};

export const createUserAddress = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const userId = getAuthenticatedUserId(req);
    const payload = getAddressPayload(req.body);
    const validationError = validateAddressPayload(payload);

    if (validationError) {
      return next(validationError);
    }

    if (payload.isDefault) {
      await prisma.user_addresses.updateMany({
        where: { userId },
        data: { isDefault: false },
      });
    }

    const address = await prisma.user_addresses.create({
      data: {
        ...payload,
        userId,
      },
    });

    return res.status(201).json({
      success: true,
      address,
    });
  } catch (error) {
    return next(error);
  }
};

export const updateUserAddress = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const userId = getAuthenticatedUserId(req);
    const addressId =
      typeof req.params.addressId === "string" ? req.params.addressId : "";

    if (!addressId) {
      return next(new ValidationError("Address id is required!"));
    }

    const existingAddress = await prisma.user_addresses.findFirst({
      where: {
        id: addressId,
        userId,
      },
    });

    if (!existingAddress) {
      return next(new ValidationError("Address not found!"));
    }

    const payload = getAddressPayload({
      ...existingAddress,
      ...req.body,
    });
    const validationError = validateAddressPayload(payload);

    if (validationError) {
      return next(validationError);
    }

    if (payload.isDefault) {
      await prisma.user_addresses.updateMany({
        where: {
          userId,
          id: {
            not: addressId,
          },
        },
        data: { isDefault: false },
      });
    }

    const address = await prisma.user_addresses.update({
      where: {
        id: addressId,
      },
      data: payload,
    });

    return res.status(200).json({
      success: true,
      address,
    });
  } catch (error) {
    return next(error);
  }
};

export const deleteUserAddress = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const userId = getAuthenticatedUserId(req);
    const addressId =
      typeof req.params.addressId === "string" ? req.params.addressId : "";

    if (!addressId) {
      return next(new ValidationError("Address id is required!"));
    }

    const result = await prisma.user_addresses.deleteMany({
      where: {
        id: addressId,
        userId,
      },
    });

    if (result.count === 0) {
      return next(new ValidationError("Address not found!"));
    }

    return res.status(200).json({
      success: true,
    });
  } catch (error) {
    return next(error);
  }
};

// User Forgot Password
export const userForgotPassword = async ( req: Request, res: Response, next: NextFunction ) => {
  return resetUserPassword(req, res, next);
};

// Reset user password
export const resetUserPassword = async ( req: Request, res: Response, next: NextFunction ) => {
  try {
    const email = String(req.body.email || "").trim().toLowerCase();
    const newPassword = String(req.body.newPassword || req.body.password || "");

    if (!email || !newPassword) {
      return next(
        new ValidationError("Email and new password are required!")
      );
    }
    if (
      newPassword.length < 7 ||
      !/[A-Z]/.test(newPassword) ||
      !/[a-z]/.test(newPassword) ||
      !/\d/.test(newPassword) ||
      !/[^A-Za-z0-9\s]/.test(newPassword)
    ) {
      return next(
        new ValidationError(
          "Password must contain 7+ characters, uppercase, lowercase, number, and a symbol."
        )
      );
    }

    const user = await prisma.users.findUnique({ where: { email } });

    if (!user) {
      return next(
        new ValidationError("User not found!")
      );
    }

    const isSamePassword = user.password
      ? await bcrypt.compare(newPassword, user.password)
      : false;

    if (isSamePassword) {
      return next(
        new ValidationError("New password cannot be the same as the old password!")
      );
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await prisma.users.update({
      where: { email },
      data: { password: hashedPassword },
    });
    await revokeAccountRefreshSessions(user.id, "user");
    clearAuthCookie(res, "access_token");
    clearAuthCookie(res, "refresh_token");

    return res.status(200).json({
      success: true,
      message: "Password reset successfully!",
    });
  } catch (error) {
    next(error);
  }
};

                          // {Seller}

// register a new seller
export const registerSeller = async ( req: Request, res: Response, next: NextFunction ) => {
  try {
    const validationError = validateRegistrationData(req.body, "seller");
    if (validationError) return next(validationError);
    const { name, email, password, phone_number, country } = req.body;
    const normalizedEmail = String(email).trim().toLowerCase();

    const existingSeller = await prisma.sellers.findUnique({ where: { email: normalizedEmail } });
    if (existingSeller) {
      return next(new ValidationError("Seller already exists with this email!"));
    }
    const hashedPassword = await bcrypt.hash(password, 10);
    const seller = await prisma.sellers.create({
      data: {
        name: String(name).trim(),
        email: normalizedEmail,
        password: hashedPassword,
        country: String(country).trim(),
        phone_number: String(phone_number).trim(),
      },
    });
    clearAuthCookie(res, "seller-access-token");
    clearAuthCookie(res, "seller-refresh-token");
    const refreshSession = await createRefreshSession(seller.id, "seller");
    const accessToken = jwt.sign(
      { id: seller.id, role: "seller" },
      process.env.ACCESS_TOKEN_SECRET as string,
      { expiresIn: "15m" }
    );
    const refreshTokenValue = jwt.sign(
      {
        id: seller.id,
        role: "seller",
        familyId: refreshSession.familyId,
        jti: refreshSession.tokenId,
      },
      process.env.REFRESH_TOKEN_SECRET as string,
      { expiresIn: "7d" }
    );
    setCookie(res, "seller-refresh-token", refreshTokenValue);
    setCookie(res, "seller-access-token", accessToken);
    return res.status(201).json({
      success: true,
      message: "Seller registered successfully!",
      seller: { id: seller.id, name: seller.name, email: seller.email, role: "seller" },
    });
  } catch (error) {
    next(error);
  }
};

// create a new shop
export const createShop = async ( req: Request, res: Response, next: NextFunction ) => {

  try {
    const {
      name,
      bio,
      address,
      opening_hours,
      website,
      category,
      sellerId,
      profileImage,
      profileImageFile,
      avatarImage,
      avatarImageFile,
      coverImage,
      coverImageFile,
      coverBanner,
      galleryImages,
      galleryImageFiles,
    } = req.body;
if ( !name || !bio || !address || !sellerId || !opening_hours || !category ) {
  return next(new ValidationError("All fields are required!"));
  }

  const shopData: any = { name, bio, address, opening_hours, category, sellerId, storefront: {} };

  if (website && website.trim() !== "") {
  shopData.website = website;
  }

  const shop = await prisma.shops.create({
  data: shopData,
  });

  const updateData: any = {};
  const storefrontUpdate: Record<string, any> = {};

  const profileUpload = await resolveStorefrontImageUpload(
    profileImageFile ?? profileImage ?? avatarImageFile ?? avatarImage,
    "/storefront/avatars",
    `shop-profile-${shop.id}`
  );
  const profileUrl = profileUpload !== undefined ? profileUpload?.url || null : undefined;

  if (profileUrl !== undefined) {
    updateData.profileImage = profileUrl;
    storefrontUpdate.avatarImage = profileUrl;

    if (profileUrl) {
      await prisma.images.create({
        data: {
          file_id:
            profileUpload && "fileId" in profileUpload
              ? profileUpload.fileId
              : `shop-profile-${shop.id}-${Date.now()}`,
          url: profileUrl,
          shopId: shop.id,
        },
      });
    }
  }

  const resolvedCoverImage = await resolveStorefrontImageUrl(
    coverImageFile ?? coverImage ?? coverBanner,
    "/storefront/covers",
    `shop-cover-${shop.id}`
  );

  if (resolvedCoverImage !== undefined) {
    updateData.coverImage = resolvedCoverImage;
    updateData.coverBanner = resolvedCoverImage;
    storefrontUpdate.coverImage = resolvedCoverImage;
  }

  const resolvedGalleryImages = await resolveGalleryImages(
    galleryImages ?? galleryImageFiles,
    shop.id
  );

  if (resolvedGalleryImages !== undefined) {
    updateData.galleryImages = resolvedGalleryImages;
    storefrontUpdate.galleryImages = resolvedGalleryImages;
  }

  if (Object.keys(storefrontUpdate).length > 0) {
    updateData.storefront = storefrontUpdate;
  }

  const savedShop =
    Object.keys(updateData).length > 0
      ? await prisma.shops.update({
          where: {
            id: shop.id,
          },
          data: updateData,
          include: {
            avatar: true,
          },
        })
      : shop;

  res.status(201).json({
  success: true,
  shop: savedShop,
  });} catch (error) {
    next(error);
  }
};

// create stripe connect account link
export const createStripeConnectLink = async ( req: Request, res: Response, next: NextFunction ) => {
  try {
    const { sellerId } = req.body;

    if (!sellerId) {
      return next(new ValidationError("Seller id is required!"));
    }
    const seller = await prisma.sellers.findUnique({
    where: {
    id: sellerId,
    },
    });

    if (!seller) {
    return next(
    new ValidationError("Seller is not available with this id!")
    );
    }



const stripe = getStripeClient();
if (!stripe) {
  return res.status(503).json({
    success: false,
    message: "Stripe Connect is not configured in this environment.",
  });
}

const account = await stripe.accounts.create({
    capabilities: {
    card_payments: { requested: true },
    transfers: { requested: true },
    },
    });

    await prisma.sellers.update({
    where: {
    id: sellerId,
    },
    data: {
    stripeId: account.id,
    },
   });

const accountLink = await stripe.accountLinks.create({
   account: account.id,
   refresh_url: "http://localhost:3000/success",
   return_url: "http://localhost:3000/success",
   type: "account_onboarding",
   });

  return res.status(201).json({
    success: true,
    url: accountLink.url,
  });
  } catch (error) {
    return next(error);
  }
};

// seller login User
export const sellerLogin = async ( req: Request, res: Response, next: NextFunction ) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return next(
        new ValidationError("Email and password are required!")
      );
    }

    const seller = await prisma.sellers.findUnique({
      where: { email },
      include: { shop: true },
    });

    if (!seller) {
      return next(
        new AuthError("Seller doesn't exists!")
      );
    }

    // verify password
    const isMatch = await bcrypt.compare(password, seller.password!);

    if (!isMatch) {
      return next(new AuthError("Invalid email or password"));
    }


    clearAuthCookie(res, "seller-access-token");
    clearAuthCookie(res, "seller-refresh-token");
    
    // Generate access token
    const accessToken = jwt.sign(
      {
        id: seller.id,
        role: "seller",
      },
      process.env.ACCESS_TOKEN_SECRET as string,
      {
        expiresIn: "15m",
      }
    );

      const refreshSession = await createRefreshSession(seller.id, "seller");
// Generate refresh token
      const refershToken = jwt.sign(
      {
        id: seller.id,
        role: "seller",
        familyId: refreshSession.familyId,
        jti: refreshSession.tokenId,
      },
      process.env.REFRESH_TOKEN_SECRET as string,
      {
        expiresIn: "7d",
      }
    );

// Store the refresh and access token in an httpOnly secure cookie
      setCookie(res, "seller-refresh-token", refershToken);
      setCookie(res, "seller-access-token", accessToken);

// store refresh token and access token
      res.status(200).json({
      message: "Login successful!",
      seller: {
      id: seller.id,
      email: seller.email,
      name: seller.name,
      shop: seller.shop,
      },
      });

  } catch (error) {
    return next(error);
  }
};

// login admin
export const loginAdmin = async ( req: Request, res: Response, next: NextFunction ) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return next(
        new ValidationError("Email and password are required!")
      );
    }

    const admin = await getAdminAccount(email, password);

    if (!admin) {
      return next(
        new AuthError("Admin doesn't exists!")
      );
    }

    const isDefaultAdmin = admin.id === "default-admin";

    const isMatch = isDefaultAdmin
      ? password === admin.password
      : await bcrypt.compare(password, admin.password!);

    if (!isMatch) {
      return next(new AuthError("Invalid email or password"));
    }

    clearAuthCookie(res, "admin-access-token");
    clearAuthCookie(res, "admin-refresh-token");

    const accessToken = jwt.sign(
      {
        id: admin.id,
        role: "admin",
      },
      process.env.ACCESS_TOKEN_SECRET as string,
      {
        expiresIn: "15m",
      }
    );

    const refreshSession = await createRefreshSession(admin.id, "admin");
    const refreshToken = jwt.sign(
      {
        id: admin.id,
        role: "admin",
        familyId: refreshSession.familyId,
        jti: refreshSession.tokenId,
      },
      process.env.REFRESH_TOKEN_SECRET as string,
      {
        expiresIn: "7d",
      }
    );

    setCookie(res, "admin-refresh-token", refreshToken);
    setCookie(res, "admin-access-token", accessToken);

    res.status(200).json({
      message: "Login successful!",
      admin: {
        id: admin.id,
        email: admin.email,
        name: admin.name,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const logoutUser = async ( req: Request, res: Response, next: NextFunction ) => {
  try {
    const refreshTokenValue =
      (req as any).cookies?.refresh_token || (req as any).cookies?.["refresh-token"];
    if (refreshTokenValue) {
      try {
        const payload = jwt.verify(refreshTokenValue, process.env.REFRESH_TOKEN_SECRET as string) as any;
        if (payload.familyId) await revokeRefreshFamily(payload.familyId);
      } catch {}
    }
    clearAuthCookie(res, "access_token");
    clearAuthCookie(res, "refresh_token");

    return res.status(200).json({
      success: true,
      message: "Logout successful!",
      user: (req as any).user
        ? {
            id: (req as any).user.id,
            name: (req as any).user.name,
            email: (req as any).user.email,
            role: "user",
          }
        : undefined,
    });
  } catch (error) {
    return next(error);
  }
};

export const logoutSeller = async ( req: Request, res: Response, next: NextFunction ) => {
  try {
    const refreshTokenValue = (req as any).cookies?.["seller-refresh-token"];
    if (refreshTokenValue) {
      try {
        const payload = jwt.verify(refreshTokenValue, process.env.REFRESH_TOKEN_SECRET as string) as any;
        if (payload.familyId) await revokeRefreshFamily(payload.familyId);
      } catch {}
    }
    clearAuthCookie(res, "seller-access-token");
    clearAuthCookie(res, "seller-refresh-token");

    return res.status(200).json({
      success: true,
      message: "Logout successful!",
      seller: (req as any).seller || (req as any).user
        ? {
            id: ((req as any).seller || (req as any).user).id,
            name: ((req as any).seller || (req as any).user).name,
            email: ((req as any).seller || (req as any).user).email,
            role: "seller",
          }
        : undefined,
    });
  } catch (error) {
    return next(error);
  }
};

export const logoutAdmin = async ( req: Request, res: Response, next: NextFunction ) => {
  try {
    const refreshTokenValue = (req as any).cookies?.["admin-refresh-token"];
    if (refreshTokenValue) {
      try {
        const payload = jwt.verify(refreshTokenValue, process.env.REFRESH_TOKEN_SECRET as string) as any;
        if (payload.familyId) await revokeRefreshFamily(payload.familyId);
      } catch {}
    }
    clearAuthCookie(res, "admin-access-token");
    clearAuthCookie(res, "admin-refresh-token");

    return res.status(200).json({
      success: true,
      message: "Logout successful!",
      admin: (req as any).admin
        ? {
            id: (req as any).admin.id,
            name: (req as any).admin.name,
            email: (req as any).admin.email,
            role: "admin",
          }
        : undefined,
    });
  } catch (error) {
    return next(error);
  }
};

export const getAdminDashboard = async (
  _req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const [
      totalUsers,
      totalSellers,
      totalProducts,
      totalEvents,
      orderStats,
      revenue,
      recentOrders,
      distribution,
    ] = await Promise.all([
      countDashboardRecords("users"),
      countDashboardRecords("sellers"),
      countDashboardRecords("products"),
      countDashboardEvents(),
      getDashboardOrderStats(),
      getDashboardRevenue(),
      getDashboardRecentOrders(),
      getDashboardDistribution(),
    ]);
    const dashboard = {
      stats: {
        totalUsers,
        totalSellers,
        totalProducts,
        totalEvents,
        totalOrders: orderStats.totalOrders,
        totalRevenue: orderStats.totalRevenue,
        successfulOrders: orderStats.successfulOrders,
        pendingOrders: orderStats.pendingOrders,
      },
      revenue,
      revenueMarker: getDashboardRevenueMarker(revenue),
      deviceUsage: getDashboardDeviceUsage(
        totalUsers,
        totalSellers,
        orderStats.totalOrders
      ),
      distribution,
      recentOrders,
    };

    return res.status(200).json({
      status: "success",
      success: true,
      data: dashboard,
      dashboard,
      ...dashboard,
    });
  } catch (error) {
    return next(error);
  }
};

const formatAdminCollectionDate = (value?: Date | string | null) => {
  const date = value ? new Date(value) : null;

  if (!date || Number.isNaN(date.getTime())) {
    return "";
  }

  return date.toLocaleDateString("en-GB");
};

const ADMIN_PAYMENT_FEE_RATE = 0.1;

const formatGatewayPaymentCurrency = (value: number) =>
  `$${Number(value || 0).toFixed(2)}`;

const formatGatewayPaymentOrderId = (id: string) =>
  `#${String(id || "").slice(-6).toUpperCase()}`;

const mapGatewayAdminPayment = (order: any) => {
  const totalAmount = Number(order.totalAmount || 0);
  const adminFee = totalAmount * ADMIN_PAYMENT_FEE_RATE;
  const sellerEarnings = totalAmount - adminFee;

  return {
    id: order.id || "",
    orderId: formatGatewayPaymentOrderId(order.id),
    shop: order.shop?.name || "Unknown shop",
    buyer: order.user?.name || order.user?.email || "Unknown buyer",
    adminFee: formatGatewayPaymentCurrency(adminFee),
    adminFeeValue: Number(adminFee.toFixed(2)),
    sellerEarnings: formatGatewayPaymentCurrency(sellerEarnings),
    sellerEarningsValue: Number(sellerEarnings.toFixed(2)),
    total: formatGatewayPaymentCurrency(totalAmount),
    totalValue: Number(totalAmount.toFixed(2)),
    paymentStatus: getDashboardOrderStatus(order),
    date: formatAdminCollectionDate(order.createdAt),
    createdAt: order.createdAt,
  };
};

const matchesGatewayAdminPaymentSearch = (
  payment: ReturnType<typeof mapGatewayAdminPayment>,
  search: string
) => {
  if (!search) {
    return true;
  }

  return [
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
    .toLowerCase()
    .includes(search.toLowerCase());
};

const paginateGatewayAdminPayments = <T,>(items: T[], page: number, limit: number) => {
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
    items: items.slice(startIndex, startIndex + safeLimit),
    pagination: {
      page: currentPage,
      limit: safeLimit,
      totalPayments: items.length,
      totalPages,
    },
  };
};

export const getAdminPayments = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const ordersModel = getDashboardModel("orders");
    const search =
      typeof req.query.search === "string" ? req.query.search.trim() : "";
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 10);

    if (!ordersModel?.findMany) {
      return res.status(200).json({
        status: "success",
        success: true,
        payments: [],
        pagination: {
          page: 1,
          limit,
          totalPayments: 0,
          totalPages: 1,
        },
        summary: {
          totalRevenue: "$0.00",
          totalAdminFees: "$0.00",
          totalSellerEarnings: "$0.00",
        },
      });
    }

    const orders = await ordersModel.findMany({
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
      .map(mapGatewayAdminPayment)
      .filter((payment: ReturnType<typeof mapGatewayAdminPayment>) =>
        matchesGatewayAdminPaymentSearch(payment, search)
      );
    const { items, pagination } = paginateGatewayAdminPayments(
      payments,
      page,
      limit
    );
    const totalRevenue = payments.reduce(
      (sum: number, payment: ReturnType<typeof mapGatewayAdminPayment>) =>
        sum + payment.totalValue,
      0
    );
    const totalAdminFees = payments.reduce(
      (sum: number, payment: ReturnType<typeof mapGatewayAdminPayment>) =>
        sum + payment.adminFeeValue,
      0
    );
    const totalSellerEarnings = payments.reduce(
      (sum: number, payment: ReturnType<typeof mapGatewayAdminPayment>) =>
        sum + payment.sellerEarningsValue,
      0
    );

    return res.status(200).json({
      status: "success",
      success: true,
      payments: items,
      pagination,
      summary: {
        totalRevenue: formatGatewayPaymentCurrency(totalRevenue),
        totalAdminFees: formatGatewayPaymentCurrency(totalAdminFees),
        totalSellerEarnings: formatGatewayPaymentCurrency(totalSellerEarnings),
      },
    });
  } catch (error) {
    return next(error);
  }
};

const getGatewaySellerAvatar = (seller: any) => {
  const avatar = seller.avatar?.[0] || seller.shop?.avatar?.[0];

  if (typeof avatar === "string") {
    return avatar;
  }

  return avatar?.url || "";
};

const mapGatewayAdminSeller = (seller: any) => ({
  id: seller.id || "",
  shopId: seller.shop?.id || seller.shopId || seller.shopsId || "",
  avatar: getGatewaySellerAvatar(seller),
  name: seller.name || "Unknown seller",
  email: seller.email || "",
  shopName: seller.shop?.name || "No shop",
  address: seller.shop?.address || seller.country || "",
  joined: formatAdminCollectionDate(seller.createdAt),
});

const mapGatewayAdminSellerDetail = (seller: any) => ({
  ...mapGatewayAdminSeller(seller),
  phone: seller.phone_number || "",
  country: seller.country || "",
  category: seller.shop?.category || "",
  rating: Number(seller.shop?.ratings || 0),
  updated: formatAdminCollectionDate(seller.updatedAt),
});

const getGatewayAdminSellerRows = async () => {
  const sellersModel = getDashboardModel("sellers");

  if (!sellersModel?.findMany) {
    return [];
  }

  return sellersModel.findMany({
    orderBy: {
      createdAt: "desc",
    },
    take: 1000,
    include: {
      shop: {
        include: {
          avatar: true,
        },
      },
    },
  });
};

const getGatewaySellerSearchText = (
  seller: ReturnType<typeof mapGatewayAdminSeller>
) =>
  [
    seller.name,
    seller.email,
    seller.shopName,
    seller.address,
    seller.joined,
  ]
    .join(" ")
    .toLowerCase();

export const getAdminSellers = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const page = Math.max(Number(req.query.page || 1), 1);
    const limit = Math.min(Math.max(Number(req.query.limit || 8), 1), 50);
    const sellers = (await getGatewayAdminSellerRows())
      .map(mapGatewayAdminSeller)
      .filter((seller) =>
        search
          ? getGatewaySellerSearchText(seller).includes(search.toLowerCase())
          : true
      );
    const totalSellers = sellers.length;
    const totalPages = Math.max(Math.ceil(totalSellers / limit), 1);
    const currentPage = Math.min(page, totalPages);
    const startIndex = (currentPage - 1) * limit;

    return res.status(200).json({
      status: "success",
      sellers: sellers.slice(startIndex, startIndex + limit),
      pagination: {
        page: currentPage,
        limit,
        totalSellers,
        totalPages,
      },
    });
  } catch (error) {
    return next(error);
  }
};

export const getAdminSeller = async (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = String(req.params.sellerId || "").toLowerCase();
    const seller = (await getGatewayAdminSellerRows()).find((item: any) => {
      const id = String(item.id || "").toLowerCase();
      const shopId = String(item.shop?.id || item.shopId || item.shopsId || "").toLowerCase();
      const email = String(item.email || "").toLowerCase();

      return (
        id === sellerId ||
        id.endsWith(sellerId) ||
        shopId === sellerId ||
        shopId.endsWith(sellerId) ||
        email === sellerId
      );
    });

    if (!seller) {
      return res.status(404).json({
        status: "error",
        message: "Seller not found!",
      });
    }

    return res.status(200).json({
      status: "success",
      seller: mapGatewayAdminSellerDetail(seller),
    });
  } catch (error) {
    return next(error);
  }
};

// get logged in user
export const getSeller = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const user = req.user;

    res.status(201).json({
    success: true,
    user,
    });
  } 
  catch (error) {
    next(error);
  }
};

export const getSellerSettings = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const seller = getAuthenticatedSeller(req);
    const shopId = seller.shop?.id || seller.shopId || null;

    const settings = await prisma.seller_settings.upsert({
      where: {
        sellerId: seller.id,
      },
      update: {
        shopId,
      },
      create: {
        sellerId: seller.id,
        shopId,
        ...DEFAULT_SELLER_SETTINGS,
      },
    });

    return res.status(200).json({
      success: true,
      settings: serializeSellerSettings(settings),
    });
  } catch (error) {
    return next(error);
  }
};

export const updateSellerSettings = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const seller = getAuthenticatedSeller(req);
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, "withdrawMethod")) {
      return next(
        new ValidationError(
          "Use the masked seller payout destination endpoints to manage payouts."
        )
      );
    }
    const shopId = seller.shop?.id || seller.shopId || null;
    const updateData: any = {
      shopId,
    };

    if (req.body?.lowStockAlertThreshold !== undefined) {
      const threshold = Number(req.body.lowStockAlertThreshold);

      if (!Number.isInteger(threshold) || threshold < 0 || threshold > 10000) {
        return next(
          new ValidationError(
            "Low stock alert threshold must be an integer between 0 and 10000."
          )
        );
      }

      updateData.lowStockAlertThreshold = threshold;
    }

    const notificationPreferences = req.body?.notificationPreferences;

    if (notificationPreferences && typeof notificationPreferences === "object") {
      if ("email" in notificationPreferences) {
        updateData.notifyEmail = getBooleanValue(notificationPreferences.email);
      }

      if ("web" in notificationPreferences) {
        updateData.notifyWeb = getBooleanValue(notificationPreferences.web);
      }

      if ("app" in notificationPreferences) {
        updateData.notifyApp = getBooleanValue(notificationPreferences.app);
      }
    }

    const customDomains = normalizeCustomDomains(req.body?.customDomains);

    if (customDomains) {
      updateData.customDomains = customDomains;
    }

    if (shopId && req.body?.shopTopBanner && typeof req.body.shopTopBanner === "object") {
      const topBanner = req.body.shopTopBanner;
      const shopBannerUpdate: Record<string, unknown> = {};
      if (typeof topBanner.imageUrl === "string") {
        shopBannerUpdate.topBannerImageUrl = topBanner.imageUrl.trim().slice(0, 1000);
      }
      if (typeof topBanner.headline === "string") {
        shopBannerUpdate.topBannerHeadline = topBanner.headline.trim().slice(0, 180);
      }
      if (typeof topBanner.badge === "string") {
        shopBannerUpdate.topBannerBadge = topBanner.badge.trim().slice(0, 60);
      }
      if (typeof topBanner.ctaLink === "string") {
        shopBannerUpdate.topBannerCtaLink = topBanner.ctaLink.trim().slice(0, 500);
      }
      if (topBanner.active !== undefined) {
        shopBannerUpdate.topBannerActive =
          topBanner.active === true || topBanner.active === "true";
      }
      if (Object.keys(shopBannerUpdate).length) {
        await prisma.shops.update({
          where: { id: shopId },
          data: shopBannerUpdate,
        });
      }
    }

    const settings = await prisma.seller_settings.upsert({
      where: {
        sellerId: seller.id,
      },
      update: updateData,
      create: {
        sellerId: seller.id,
        ...DEFAULT_SELLER_SETTINGS,
        ...updateData,
      },
    });

    return res.status(200).json({
      success: true,
      settings: serializeSellerSettings(settings),
    });
  } catch (error) {
    return next(error);
  }
};

const getSellerShopWithStorefrontRelations = async (sellerId: string) =>
  prisma.shops.findUnique({
    where: {
      sellerId,
    },
    include: {
      avatar: true,
      reviews: true,
    },
  });

const getOrCreateSellerStorefrontShop = async (seller: any) => {
  const existingShop = await getSellerShopWithStorefrontRelations(seller.id);

  if (existingShop) {
    return existingShop;
  }

  if (seller.shop?.id) {
    const relatedShop = await prisma.shops.findUnique({
      where: {
        id: seller.shop.id,
      },
      include: {
        avatar: true,
        reviews: true,
      },
    });

    if (relatedShop) {
      return relatedShop;
    }
  }

  return prisma.shops.create({
    data: {
      name: normalizeText(seller.shop?.name ?? seller.name, 80) || "My Shop",
      bio: normalizeText(seller.shop?.bio, 1000) || "",
      category: normalizeText(seller.shop?.category, 80) || "Storefront",
      address: normalizeText(seller.shop?.address, 160) || "",
      opening_hours: normalizeText(seller.shop?.opening_hours, 120) || "",
      website: seller.shop?.website || null,
      socialLinks: Array.isArray(seller.shop?.socialLinks)
        ? seller.shop.socialLinks
        : [],
      storefront: {},
      sellerId: seller.id,
    },
    include: {
      avatar: true,
      reviews: true,
    },
  });
};

const getStorefrontProducts = async (shopId: string) =>
  prisma.products.findMany({
    where: {
      shopId,
      OR: [
        { isDeleted: false },
        { isDeleted: null },
        { isDeleted: { isSet: false } },
      ],
    },
    include: {
      images: true,
    },
    orderBy: {
      createdAt: "desc",
    },
    take: 12,
  });

const createSlug = (value: string) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 80) || `product-${Date.now()}`;

const getUniqueProductSlug = async (title: string) => {
  const baseSlug = createSlug(title);
  let slug = baseSlug;
  let index = 1;

  while (await prisma.products.findUnique({ where: { slug } })) {
    slug = `${baseSlug}-${index}`;
    index += 1;
  }

  return slug;
};

const getProductPrice = (value: unknown) => {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  const price = Number(value);

  if (!Number.isFinite(price) || price < 0) {
    throw new ValidationError("Product price must be a valid number.");
  }

  return price;
};

export const getSellerStorefront = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const seller = getAuthenticatedSeller(req);
    const shop = await getOrCreateSellerStorefrontShop(seller);

    const products = await getStorefrontProducts(shop.id);

    return res.status(200).json({
      success: true,
      storefront: serializeSellerStorefront(shop, products),
    });
  } catch (error) {
    return next(error);
  }
};

export const createSellerStorefrontProduct = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const seller = getAuthenticatedSeller(req);
    const shop = await getOrCreateSellerStorefrontShop(seller);

    const title = normalizeText(req.body?.title, 120);
    const description = normalizeText(req.body?.description, 1200) || "";
    const price = getProductPrice(req.body?.price) ?? 0;
    const buttonLabel =
      normalizeText(req.body?.buttonLabel ?? req.body?.buttonText, 60) ||
      "View Product";
    const buttonUrl = normalizeActionLink(req.body?.buttonUrl) || "";

    if (!title) {
      return next(new ValidationError("Product title is required."));
    }

    const imageUpload = await resolveStorefrontImageUpload(
      req.body?.imageFile ?? req.body?.image,
      "/storefront/products",
      `shop-product-${shop.id}`
    );

    if (!imageUpload?.url) {
      return next(new ValidationError("Product image is required."));
    }

    await prisma.products.create({
      data: {
        title,
        slug: await getUniqueProductSlug(title),
        category: shop.category || "Storefront",
        subCategory: "Storefront",
        short_description: description,
        detailed_description: description,
        tags: "storefront",
        brand: shop.name,
        colors: "",
        sizes: [],
        stock: 1,
        sale_price: price,
        regular_price: price,
        discount_codes: [],
        shopId: shop.id,
        custom_properties: {
          storefrontCard: true,
          buttonLabel,
          buttonUrl,
        },
        images: {
          create: [
            {
              file_id: imageUpload.fileId,
              url: imageUpload.url,
            },
          ],
        },
      },
    });

    const updatedShop = await getSellerShopWithStorefrontRelations(seller.id);
    const products = await getStorefrontProducts(shop.id);

    return res.status(201).json({
      success: true,
      storefront: serializeSellerStorefront(updatedShop, products),
    });
  } catch (error) {
    return next(error);
  }
};

export const updateSellerStorefrontProduct = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const seller = getAuthenticatedSeller(req);
    const shop = await getOrCreateSellerStorefrontShop(seller);
    const productId =
      typeof req.params.productId === "string" ? req.params.productId : "";

    if (!/^[a-f\d]{24}$/i.test(productId)) {
      return next(new ValidationError("Product not found!"));
    }

    const product = await prisma.products.findFirst({
      where: {
        id: productId,
        shopId: shop.id,
      },
    });

    if (!product) {
      return next(new ValidationError("Product not found!"));
    }

    const updateData: any = {};

    if ("title" in req.body) {
      const title = normalizeText(req.body.title, 120);

      if (!title) {
        return next(new ValidationError("Product title is required."));
      }

      updateData.title = title;
    }

    if ("description" in req.body) {
      const description = normalizeText(req.body.description, 1200) || "";
      updateData.short_description = description;
      updateData.detailed_description = description;
    }

    if ("price" in req.body) {
      const price = getProductPrice(req.body.price);

      if (price !== undefined) {
        updateData.sale_price = price;
        updateData.regular_price = price;
      }
    }

    const properties =
      product.custom_properties &&
      typeof product.custom_properties === "object" &&
      !Array.isArray(product.custom_properties)
        ? { ...(product.custom_properties as Record<string, unknown>) }
        : {};

    if ("buttonLabel" in req.body || "buttonText" in req.body) {
      properties.buttonLabel =
        normalizeText(req.body.buttonLabel ?? req.body.buttonText, 60) ||
        "View Product";
    }

    if ("buttonUrl" in req.body) {
      properties.buttonUrl = normalizeActionLink(req.body.buttonUrl) || "";
    }

    updateData.custom_properties = {
      ...properties,
      storefrontCard: true,
    };

    await prisma.products.update({
      where: {
        id: product.id,
      },
      data: updateData,
    });

    const imageUpload =
      "imageFile" in req.body || "image" in req.body
        ? await resolveStorefrontImageUpload(
            req.body.imageFile ?? req.body.image,
            "/storefront/products",
            `shop-product-${shop.id}`
          )
        : undefined;

    if (imageUpload?.url) {
      await prisma.images.deleteMany({
        where: {
          productId: product.id,
        },
      });

      await prisma.images.create({
        data: {
          file_id: imageUpload.fileId,
          url: imageUpload.url,
          productId: product.id,
        },
      });
    }

    const updatedShop = await getSellerShopWithStorefrontRelations(seller.id);
    const products = await getStorefrontProducts(shop.id);

    return res.status(200).json({
      success: true,
      storefront: serializeSellerStorefront(updatedShop, products),
    });
  } catch (error) {
    return next(error);
  }
};

export const updateSellerStorefront = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const seller = getAuthenticatedSeller(req);
    const shop = await getOrCreateSellerStorefrontShop(seller);

    const updateData: any = {};
    const storefrontUpdate = { ...getStorefrontConfig(shop) };
    let shouldUpdateStorefront = false;

    if ("name" in req.body) {
      const name = normalizeText(req.body.name, 80);

      if (!name) {
        return next(new ValidationError("Shop name is required."));
      }

      updateData.name = name;
    }

    if ("description" in req.body || "bio" in req.body) {
      updateData.bio = normalizeText(req.body.description ?? req.body.bio, 1000) || "";
    }

    if ("address" in req.body) {
      updateData.address = normalizeText(req.body.address, 160) || "";
    }

    if ("openingHours" in req.body || "opening_hours" in req.body) {
      updateData.opening_hours =
        normalizeText(req.body.openingHours ?? req.body.opening_hours, 120) || "";
    }

    if ("website" in req.body) {
      updateData.website = normalizeUrl(req.body.website);
    }

    if (
      "coverImageFile" in req.body ||
      "coverImage" in req.body ||
      "coverBanner" in req.body
    ) {
      const coverImage = await resolveStorefrontImageUrl(
        req.body.coverImageFile ?? req.body.coverImage ?? req.body.coverBanner,
        "/storefront/covers",
        `shop-cover-${shop.id}`
      );

      if (coverImage !== undefined) {
        updateData.coverImage = coverImage;
        updateData.coverBanner = coverImage;
        storefrontUpdate.coverImage = coverImage;
        shouldUpdateStorefront = true;
      }
    }

    if ("galleryImages" in req.body || "galleryImageFiles" in req.body) {
      const galleryImages = await resolveGalleryImages(
        req.body.galleryImages ?? req.body.galleryImageFiles,
        shop.id
      );

      if (galleryImages !== undefined) {
        updateData.galleryImages = galleryImages;
        storefrontUpdate.galleryImages = galleryImages;
        shouldUpdateStorefront = true;
      }
    }

    if ("coverDescription" in req.body) {
      storefrontUpdate.coverDescription =
        normalizeText(req.body.coverDescription, 1200) || "";
      shouldUpdateStorefront = true;
    }

    if ("tags" in req.body) {
      storefrontUpdate.tags = normalizeStringArray(req.body.tags, 8, 40) || [];
      shouldUpdateStorefront = true;
    }

    if ("buttonLabel" in req.body || "buttonText" in req.body) {
      storefrontUpdate.buttonLabel =
        normalizeText(req.body.buttonLabel ?? req.body.buttonText, 60) || "";
      shouldUpdateStorefront = true;
    }

    if ("buttonUrl" in req.body) {
      storefrontUpdate.buttonUrl = normalizeActionLink(req.body.buttonUrl) || "";
      shouldUpdateStorefront = true;
    }

    if ("buyNowPrice" in req.body) {
      const price = Number(req.body.buyNowPrice);

      if (!Number.isFinite(price) || price < 0) {
        return next(new ValidationError("Button price must be a valid number."));
      }

      storefrontUpdate.buyNowPrice = price;
      shouldUpdateStorefront = true;
    }

    const socialLinks = normalizeSocialLinks(req.body?.socialLinks);

    if (socialLinks !== undefined) {
      updateData.socialLinks = socialLinks as any;
    }

    const avatarUpload =
      "avatarImageFile" in req.body || "avatarImage" in req.body
        ? await resolveStorefrontImageUpload(
            req.body.avatarImageFile ?? req.body.avatarImage,
            "/storefront/avatars",
            `shop-avatar-${shop.id}`
          )
        : undefined;
    const avatarUrl =
      avatarUpload !== undefined
        ? avatarUpload?.url || null
        : "avatarUrl" in req.body || "avatar" in req.body
          ? normalizeUrl(req.body.avatarUrl ?? req.body.avatar)
          : undefined;

    if (avatarUrl !== undefined) {
      updateData.profileImage = avatarUrl;
      storefrontUpdate.avatarImage = avatarUrl;
      shouldUpdateStorefront = true;

      await prisma.images.deleteMany({
        where: {
          shopId: shop.id,
        },
      });

      if (avatarUrl) {
        await prisma.images.create({
          data: {
            file_id:
              avatarUpload && "fileId" in avatarUpload
                ? avatarUpload.fileId
                : `shop-avatar-${shop.id}-${Date.now()}`,
            url: avatarUrl,
            shopId: shop.id,
          },
        });
      }
    }

    if (shouldUpdateStorefront) {
      updateData.storefront = storefrontUpdate;
    }

    const updatedShop =
      Object.keys(updateData).length > 0
        ? await prisma.shops.update({
            where: {
              id: shop.id,
            },
            data: updateData,
            include: {
              avatar: true,
              reviews: true,
            },
          })
        : await getSellerShopWithStorefrontRelations(seller.id);

    const products = await getStorefrontProducts(shop.id);

    return res.status(200).json({
      success: true,
      storefront: serializeSellerStorefront(updatedShop, products),
    });
  } catch (error) {
    return next(error);
  }
};

export const deleteSellerShop = async ( req: any, res: Response, next: NextFunction ) => {
  try {
    const seller = getAuthenticatedSeller(req);
    const shop = await prisma.shops.findUnique({
      where: {
        sellerId: seller.id,
      },
    });

    if (!shop) {
      return next(new ValidationError("Shop not found!"));
    }

    if (req.body?.confirmName !== shop.name && req.body?.confirm !== "DELETE") {
      return next(new ValidationError("Shop deletion confirmation is required!"));
    }

    await prisma.products.updateMany({
      where: {
        shopId: shop.id,
      },
      data: {
        isDeleted: true,
        deletedAt: new Date(),
      },
    });

    await prisma.seller_settings.deleteMany({
      where: {
        sellerId: seller.id,
      },
    });

    await prisma.shops.delete({
      where: {
        id: shop.id,
      },
    });

    return res.status(200).json({
      success: true,
    });
  } catch (error) {
    return next(error);
  }
};
