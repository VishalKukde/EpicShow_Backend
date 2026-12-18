import crypto from "crypto";
import mongoose from "mongoose";
import Coupon from "../model/Coupon.js";
import Event from "../../event/models/Event.js";
import UserCoupon from "../model/UserCoupon.js";
import {
  calculateOfferDiscount,
  getExpiredOfferCouponIds,
  getOfferCategory,
  getOfferCouponDefinition,
  isOfferCouponExpired,
  listOfferCategories,
} from "../data/offers.catalog.js";

const usageLimitExpr = (operator) => ({
  $expr: {
    [operator]: [{ $ifNull: ["$usedCount", 0] }, { $ifNull: ["$usageLimit", 1000] }],
  },
});
const USAGE_LIMIT_REACHED = usageLimitExpr("$gte");
const USAGE_LIMIT_AVAILABLE = usageLimitExpr("$lt");

const USER_COUPON_STATUS = {
  ACTIVE: "ACTIVE",
  USED: "USED",
  EXPIRED: "EXPIRED",
};

const normalizeId = (value) => {
  if (!value) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "object" && typeof value.toString === "function") {
    return value.toString().trim();
  }
  return String(value).trim();
};

const roundCurrency = (value) => Number(Number(value || 0).toFixed(2));

const createOfferError = (message, statusCode) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
};

const applySession = (query, session) => (session ? query.session(session) : query);

const toUpperCode = (value) => String(value || "").trim().toUpperCase();

const generateCandidateCode = (prefix) => {
  const safePrefix = String(prefix || "SAVE")
    .replace(/[^A-Z0-9]/gi, "")
    .toUpperCase()
    .slice(0, 8);

  return `${safePrefix}${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
};

// `byCode: false` resolves only an exact coupon id, never a typed-in code.
export const resolveCouponDefinition = async (couponId, code, { byCode = true } = {}) => {
  const rawId = normalizeId(couponId);
  const rawCode = toUpperCode(code);

  if (!rawId && !rawCode) return null;

  // 1. Try finding in MongoDB Coupon collection
  let dbCoupon = null;
  if (rawId && mongoose.Types.ObjectId.isValid(rawId)) {
    dbCoupon = await Coupon.findById(rawId).lean();
  }
  if (!dbCoupon && rawCode) {
    dbCoupon = await Coupon.findOne({ code: rawCode }).lean();
  }
  if (!dbCoupon && rawId && byCode) {
    dbCoupon = await Coupon.findOne({ code: rawId.toUpperCase() }).lean();
  }

  if (dbCoupon) {
    const validTillStr = new Date(dbCoupon.validTill).toISOString();
    return {
      _id: String(dbCoupon._id),
      id: String(dbCoupon._id),
      categoryId: dbCoupon.categoryId || "general",
      categoryTitle: dbCoupon.categoryTitle || "General",
      title: dbCoupon.title,
      description: dbCoupon.description || "",
      discountType: dbCoupon.discountType,
      value: dbCoupon.value,
      maxDiscount: dbCoupon.maxDiscount ?? null,
      minAmount: dbCoupon.minAmount ?? 0,
      validTill: validTillStr,
      startDate: dbCoupon.startDate ? new Date(dbCoupon.startDate).toISOString() : new Date().toISOString(),
      applicableBookingTypes: dbCoupon.applicableBookingTypes || ["movie", "event", "sport", "gaming"],
      codePrefix: dbCoupon.code,
      status: dbCoupon.status || "active",
      discountLabel:
        dbCoupon.discountLabel ||
        (dbCoupon.discountType === "PERCENT"
          ? `${dbCoupon.value}% OFF${dbCoupon.maxDiscount ? ` up to ₹${dbCoupon.maxDiscount}` : ""}`
          : `₹${dbCoupon.value} OFF`),
      conditions: dbCoupon.conditions || [],
      organizationId: dbCoupon.organizationId ? String(dbCoupon.organizationId) : null,
      listingIds: (dbCoupon.listingIds || []).map(String),
      isDbCoupon: true,
      mongoCouponId: dbCoupon._id,
    };
  }

  // 2. Try static catalog
  const catalogDef = getOfferCouponDefinition(rawId);
  return catalogDef;
};

/** Why an organizer's coupon cannot be used on this item, or null when it can. */
export const scopeProblem = (couponDefinition, scope) => {
  if (!couponDefinition?.organizationId) return null;
  if (!scope?.itemId || String(scope.organizationId || "") !== couponDefinition.organizationId) {
    return "Valid only on the organizer's own events";
  }
  if (couponDefinition.listingIds?.length && !couponDefinition.listingIds.includes(String(scope.itemId))) {
    return "Not valid for this event";
  }
  return null;
};

/** Which organization owns the item being bought, so an organizer's coupon can be checked against it. */
export const loadScope = async (itemId, session) => {
  const id = normalizeId(itemId);
  if (!id || !mongoose.Types.ObjectId.isValid(id)) return null;
  const event = await applySession(Event.findById(id).select("organizationId"), session).lean();
  return event ? { itemId: id, organizationId: event.organizationId ? String(event.organizationId) : null } : null;
};

const buildEligibility = ({ couponDefinition, status, amount, bookingType, scope }) => {
  if (status !== USER_COUPON_STATUS.ACTIVE) {
    const isDeactivated = couponDefinition.status && couponDefinition.status !== "active";
    const reason =
      status === USER_COUPON_STATUS.USED
        ? "Already used"
        : isDeactivated
        ? "Coupon is currently inactive"
        : "Expired";

    return {
      isEligible: false,
      estimatedDiscount: 0,
      ineligibilityReason: reason,
    };
  }

  const outOfScope = scopeProblem(couponDefinition, scope);
  if (outOfScope) {
    return { isEligible: false, estimatedDiscount: 0, ineligibilityReason: outOfScope };
  }

  if (bookingType && !couponDefinition.applicableBookingTypes.includes(bookingType)) {
    return {
      isEligible: false,
      estimatedDiscount: 0,
      ineligibilityReason: `Valid only on ${couponDefinition.applicableBookingTypes.join(", ")} bookings`,
    };
  }

  if (typeof amount === "number" && amount < Number(couponDefinition.minAmount || 0)) {
    return {
      isEligible: false,
      estimatedDiscount: 0,
      ineligibilityReason: `Minimum booking amount is ₹${couponDefinition.minAmount}`,
    };
  }

  const estimatedDiscount =
    typeof amount === "number"
      ? calculateOfferDiscount(couponDefinition, amount)
      : 0;

  return {
    isEligible: true,
    estimatedDiscount,
    ineligibilityReason: null,
  };
};

const serializeCollectedCoupon = (userCoupon, couponDefinition, options = {}) => {
  if (!couponDefinition) {
    return null;
  }

  const isDeactivated = couponDefinition.status && couponDefinition.status !== "active";
  const isExpired = isDeactivated || new Date(couponDefinition.validTill).getTime() < Date.now();
  const resolvedStatus =
    userCoupon.status === USER_COUPON_STATUS.ACTIVE && isExpired
      ? USER_COUPON_STATUS.EXPIRED
      : userCoupon.status;

  const amount =
    typeof options.amount === "number" && Number.isFinite(options.amount)
      ? roundCurrency(options.amount)
      : undefined;
  const bookingType = options.bookingType || null;
  const eligibility = buildEligibility({
    couponDefinition,
    status: resolvedStatus,
    amount,
    bookingType,
    scope: options.scope,
  });

  return {
    ...couponDefinition,
    id: normalizeId(userCoupon._id),
    _id: normalizeId(userCoupon._id),
    couponId: normalizeId(userCoupon.couponId || couponDefinition._id),
    code: userCoupon.code || couponDefinition.code || couponDefinition.codePrefix,
    status: resolvedStatus,
    allocatedAt: userCoupon.allocatedAt,
    collectedAt: userCoupon.collectedAt,
    usedAt: userCoupon.usedAt,
    usedBookingId: userCoupon.usedBookingId,
    ...eligibility,
  };
};

export const syncExpiredCouponsForUser = async (userId, options = {}) => {
  const normalizedUserId = normalizeId(userId);

  if (!normalizedUserId) {
    return;
  }

  const expiredCatalogIds = getExpiredOfferCouponIds();
  const now = new Date();

  // Find expired DB coupons
  const expiredDbCoupons = await Coupon.find({
    validTill: { $lt: now },
  }).select("_id").lean();
  const expiredDbCouponIds = expiredDbCoupons.map((c) => c._id);

  const allExpiredCouponIds = [
    ...expiredCatalogIds,
    ...expiredDbCouponIds,
  ];

  if (!allExpiredCouponIds.length) {
    return;
  }

  const query = UserCoupon.updateMany(
    {
      userId: normalizedUserId,
      status: USER_COUPON_STATUS.ACTIVE,
      couponId: { $in: allExpiredCouponIds },
    },
    {
      $set: {
        status: USER_COUPON_STATUS.EXPIRED,
      },
    }
  );

  await applySession(query, options.session);
};

const generateUniqueCouponCode = async (couponDefinition) => {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = generateCandidateCode(couponDefinition.codePrefix);
    const existing = await UserCoupon.exists({ code });

    if (!existing) {
      return code;
    }
  }

  throw createOfferError("Unable to generate coupon code", 500);
};

export const collectCouponForUser = async (userId, couponId) => {
  const normalizedUserId = normalizeId(userId);

  if (!normalizedUserId) {
    throw createOfferError("Missing user id", 400);
  }

  // Collecting by code would let anyone claim coupons that were only allocated
  // to specific users.
  const couponDefinition = await resolveCouponDefinition(couponId, undefined, {
    byCode: false,
  });
  if (!couponDefinition) {
    throw createOfferError("Offer coupon not found", 404);
  }

  if (couponDefinition.status && couponDefinition.status !== "active") {
    throw createOfferError("This coupon is currently inactive", 400);
  }

  if (new Date(couponDefinition.validTill).getTime() < Date.now()) {
    throw createOfferError("This coupon is no longer available", 400);
  }

  await syncExpiredCouponsForUser(normalizedUserId);

  const resolvedCouponId = couponDefinition._id || couponDefinition.id;
  const existing = await UserCoupon.findOne({
    userId: normalizedUserId,
    couponId: resolvedCouponId,
  });

  if (existing) {
    return {
      alreadyCollected: true,
      coupon: serializeCollectedCoupon(existing, couponDefinition),
    };
  }

  const code =
    couponDefinition.code ||
    couponDefinition.codePrefix ||
    (await generateUniqueCouponCode(couponDefinition));

  const created = await UserCoupon.create({
    userId: normalizedUserId,
    couponId: resolvedCouponId,
    code,
    status: USER_COUPON_STATUS.ACTIVE,
    collectedAt: new Date(),
  });

  return {
    alreadyCollected: false,
    coupon: serializeCollectedCoupon(created, couponDefinition),
  };
};

export const getCollectedCouponsForUser = async (userId, options = {}) => {
  const normalizedUserId = normalizeId(userId);

  if (!normalizedUserId) {
    throw createOfferError("Missing user id", 400);
  }

  await syncExpiredCouponsForUser(normalizedUserId);

  const query = UserCoupon.find({ userId: normalizedUserId }).sort({
    collectedAt: -1,
  });
  const coupons = await applySession(query, options.session);

  const serializedCoupons = (
    await Promise.all(
      coupons.map(async (userCoupon) => {
        const def = await resolveCouponDefinition(
          userCoupon.couponId || userCoupon._id,
          userCoupon.code
        );
        if (!def) return null;
        return serializeCollectedCoupon(userCoupon, def, {
          amount: options.amount,
          bookingType: options.bookingType,
          scope: options.scope,
        });
      })
    )
  ).filter(Boolean);

  const grouped = {
    ACTIVE: serializedCoupons.filter((coupon) => coupon.status === USER_COUPON_STATUS.ACTIVE),
    USED: serializedCoupons.filter((coupon) => coupon.status === USER_COUPON_STATUS.USED),
    EXPIRED: serializedCoupons.filter((coupon) => coupon.status === USER_COUPON_STATUS.EXPIRED),
  };

  return {
    coupons: serializedCoupons,
    grouped,
    counts: {
      total: serializedCoupons.length,
      active: grouped.ACTIVE.length,
      used: grouped.USED.length,
      expired: grouped.EXPIRED.length,
    },
  };
};

export const getEligibleCouponsForUser = async (userId, options = {}) => {
  const amount = roundCurrency(options.amount);
  const bookingType = String(options.bookingType || "").trim().toLowerCase();

  const { grouped } = await getCollectedCouponsForUser(userId, {
    amount,
    bookingType,
    scope: await loadScope(options.itemId),
  });

  return grouped.ACTIVE
    .filter((coupon) => coupon.isEligible)
    .sort((left, right) => {
      if (right.estimatedDiscount !== left.estimatedDiscount) {
        return right.estimatedDiscount - left.estimatedDiscount;
      }

      return new Date(left.validTill).getTime() - new Date(right.validTill).getTime();
    });
};

const findRequestedUserCoupon = async ({ userId, couponInput, session }) => {
  const normalizedUserId = normalizeId(userId);
  const requestedId = normalizeId(
    couponInput?.userCouponId || couponInput?.id || couponInput?._id
  );
  const requestedCode = toUpperCode(couponInput?.code);
  const requestedCouponId = normalizeId(couponInput?.couponId);

  if (!requestedId && !requestedCode && !requestedCouponId) {
    throw createOfferError("Invalid coupon selection", 400);
  }

  const orFilters = [];
  if (requestedId) {
    if (mongoose.Types.ObjectId.isValid(requestedId)) {
      orFilters.push({ _id: requestedId });
    }
    orFilters.push({ couponId: requestedId });
  }

  if (requestedCode) {
    orFilters.push({ code: requestedCode });
  }

  if (requestedCouponId) {
    if (mongoose.Types.ObjectId.isValid(requestedCouponId)) {
      orFilters.push({ couponId: requestedCouponId });
    } else {
      orFilters.push({ couponId: requestedCouponId });
    }
  }

  const query = UserCoupon.findOne({
    userId: normalizedUserId,
    $or: orFilters,
  });
  return applySession(query, session);
};

export const resolveCouponApplication = async ({
  userId,
  couponInput,
  amount,
  bookingType,
  itemId,
  session,
}) => {
  if (!couponInput) {
    return null;
  }

  const normalizedUserId = normalizeId(userId);

  if (!normalizedUserId) {
    throw createOfferError("Missing user id", 400);
  }

  await syncExpiredCouponsForUser(normalizedUserId, { session });

  const userCoupon = await findRequestedUserCoupon({
    userId: normalizedUserId,
    couponInput,
    session,
  });

  if (!userCoupon) {
    throw createOfferError("Collect this coupon before applying it", 404);
  }

  const couponDefinition = await resolveCouponDefinition(
    userCoupon.couponId || userCoupon._id,
    userCoupon.code
  );

  if (!couponDefinition) {
    throw createOfferError("This coupon is no longer available", 404);
  }

  const isDeactivated = couponDefinition.status && couponDefinition.status !== "active";
  if (isDeactivated) {
    throw createOfferError("This coupon is currently inactive", 400);
  }

  const isExpired = new Date(couponDefinition.validTill).getTime() < Date.now();
  if (userCoupon.status === USER_COUPON_STATUS.ACTIVE && isExpired) {
    userCoupon.status = USER_COUPON_STATUS.EXPIRED;
    await userCoupon.save({ session });
    throw createOfferError("Coupon has expired", 400);
  }

  if (userCoupon.status === USER_COUPON_STATUS.USED) {
    throw createOfferError("Coupon has already been used", 409);
  }

  if (userCoupon.status === USER_COUPON_STATUS.EXPIRED) {
    throw createOfferError("Coupon has expired", 400);
  }

  if (
    couponDefinition.isDbCoupon &&
    (await applySession(
      Coupon.exists({ _id: couponDefinition.mongoCouponId, ...USAGE_LIMIT_REACHED }),
      session
    ))
  ) {
    throw createOfferError("This coupon has reached its usage limit", 409);
  }

  const normalizedBookingType = String(bookingType || "").trim().toLowerCase();

  if (
    normalizedBookingType &&
    !couponDefinition.applicableBookingTypes.includes(normalizedBookingType)
  ) {
    throw createOfferError(
      `Coupon is not valid for ${normalizedBookingType} bookings`,
      400
    );
  }

  if (couponDefinition.organizationId) {
    const problem = scopeProblem(couponDefinition, await loadScope(itemId, session));
    if (problem) throw createOfferError(problem, 400);
  }

  const bookingAmount = roundCurrency(amount);

  if (bookingAmount < Number(couponDefinition.minAmount || 0)) {
    throw createOfferError(
      `Minimum booking amount is ₹${couponDefinition.minAmount}`,
      400
    );
  }

  const discountAmount = calculateOfferDiscount(couponDefinition, bookingAmount);

  if (discountAmount <= 0) {
    throw createOfferError("Coupon is not eligible for this booking", 400);
  }

  return {
    couponId: couponDefinition.id || couponDefinition._id,
    userCouponId: normalizeId(userCoupon._id),
    code: userCoupon.code,
    discountAmount,
    couponDefinition,
  };
};

// Accepts the collected coupon as `userCouponId` (or `couponId`). Pass `session`
// so that a failed booking releases the coupon again.
export const markCollectedCouponUsed = async ({
  userId,
  userCouponId,
  couponId,
  bookingId,
  session,
}) => {
  const requestedId = normalizeId(userCouponId || couponId);

  if (!requestedId) {
    return null;
  }

  const normalizedUserId = normalizeId(userId);
  const normalizedBookingId = normalizeId(bookingId);

  const orFilters = [];
  if (mongoose.Types.ObjectId.isValid(requestedId)) {
    orFilters.push({ _id: requestedId });
  }
  orFilters.push({ couponId: requestedId });
  orFilters.push({ code: requestedId.toUpperCase() });

  const userCoupon = await applySession(
    UserCoupon.findOne({
      userId: normalizedUserId,
      $or: orFilters,
    }),
    session
  );

  if (!userCoupon) {
    throw createOfferError("Collected coupon not found", 404);
  }

  if (userCoupon.status === USER_COUPON_STATUS.USED) {
    throw createOfferError("Coupon has already been used", 409);
  }

  // Expiry was checked when the order was priced; the discount is already given.
  const couponDefinition = await resolveCouponDefinition(
    userCoupon.couponId || userCoupon._id,
    userCoupon.code
  );

  // Both updates are conditional, so concurrent payments cannot reuse the coupon
  // or push it past its usage limit.
  const markedCoupon = await UserCoupon.findOneAndUpdate(
    { _id: userCoupon._id, status: { $ne: USER_COUPON_STATUS.USED } },
    {
      $set: {
        status: USER_COUPON_STATUS.USED,
        usedAt: new Date(),
        usedBookingId: normalizedBookingId || null,
      },
    },
    { new: true, session }
  );

  if (!markedCoupon) {
    throw createOfferError("Coupon has already been used", 409);
  }

  if (couponDefinition?.isDbCoupon && couponDefinition.mongoCouponId) {
    const counted = await Coupon.findOneAndUpdate(
      { _id: couponDefinition.mongoCouponId, ...USAGE_LIMIT_AVAILABLE },
      { $inc: { usedCount: 1 } },
      { new: true, session }
    );

    if (!counted) {
      // Without a transaction there is nothing to roll the coupon back.
      if (!session) {
        await UserCoupon.updateOne(
          { _id: userCoupon._id },
          { $set: { status: userCoupon.status, usedAt: null, usedBookingId: null } }
        );
      }
      throw createOfferError("This coupon has reached its usage limit", 409);
    }
  }

  return markedCoupon;
};

export const getPublicOfferCategories = () => ({
  categories: listOfferCategories(),
});

export const getPublicOfferCategory = (categoryId) => {
  const category = getOfferCategory(categoryId);

  if (!category) {
    throw createOfferError("Offer category not found", 404);
  }

  return category;
};

/** Collect a coupon by the code its organizer shared. Only active, in-date coupons can be claimed. */
export const claimCouponByCode = async (userId, code) => {
  const clean = toUpperCode(code);
  if (!clean) throw createOfferError("Enter a coupon code", 400);
  const coupon = await Coupon.findOne({ code: clean }).select("_id").lean();
  if (!coupon) throw createOfferError("That coupon code was not found", 404);
  return collectCouponForUser(userId, String(coupon._id));
};
