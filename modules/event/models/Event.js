import mongoose, { Schema } from "mongoose";

export const EVENT_CATEGORIES = [
  "gaming",
  "concert",
  "workshop",
  "conference",
  "festival",
  "comedy",
  "sports",
  "screening",
  "other",
]

export const LISTING_TYPES = ["event", "sports", "gaming", "movie"];

/**
 * Marketplace state of an organizer listing. `status` stays the field every
 * public query reads: it is "approved" only while the lifecycle is published
 * (or completed), so unapproved listings can never show up for customers.
 */
export const LISTING_LIFECYCLES = [
  "draft",
  "submitted",
  "under_review",
  "changes_requested",
  "rejected",
  "approved",
  "scheduled",
  "published",
  "disabled",
  "cancelled",
  "completed",
  "archived",
]

export const EVENT_STATUSES = [
  "draft",
  "pending",
  "approved",
  "rejected",
]
const ticketTypeSchema = new Schema(
  {
    // Stable id used to count sales, so a ticket type can be renamed.
    key: {
      type: String,
      default: "",
    },
    description: {
      type: String,
      default: "",
      trim: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    price: {
      type: Number,
      required: true,
      min: 0,
    },
    totalSeats: {
      type: Number,
      required: true,
      min: 0,
    },
    availableSeats: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { _id: false }
);

const eventSchema = new Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
    },

    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },

    description: {
      type: String,
      required: true,
    },

    category: {
      type: String,
      enum: EVENT_CATEGORIES,
      required: true,
    },

    status: {
      type: String,
      enum: EVENT_STATUSES,
      default: "pending",
    },

    organizerId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    city: {
      type: String,
      required: true,
      trim: true,
    },

    venue: {
      type: String,
      required: true,
      trim: true,
    },

    address: {
      type: String,
      required: true,
    },

    venueId: {
      type: String,
      default: null,
    },

    startDateTime: {
      type: Date,
      required: true,
    },

    endDateTime: {
      type: Date,
      required: true,
    },

    bannerImage: {
      type: String,
      default: "",
    },

    galleryImages: {
      type: [String],
      default: [],
    },

    ticketTypes: {
      type: [ticketTypeSchema],
      required: true,
    },

    highlights: {
      type: [String],
      default: [],
    },

    rules: {
      type: [String],
      default: [],
    },

    organizerName: { type: String, default: "", trim: true },
    language: { type: String, default: "", trim: true },
    ageLimit: { type: String, default: "", trim: true },
    lineup: { type: [String], default: [] },
    faqs: {
      type: [{ _id: false, question: String, answer: String }],
      default: [],
    },
    bookingOpen: { type: Boolean, default: true },

    isFeatured: {
      type: Boolean,
      default: false,
    },

    // ---- Marketplace (organizer listings). Absent on platform-owned events. ----
    organizationId: { type: Schema.Types.ObjectId, ref: "Organization", default: null, index: true },
    listingType: { type: String, enum: LISTING_TYPES, default: "event" },
    lifecycle: { type: String, enum: LISTING_LIFECYCLES, index: true },
    /** Category-specific fields, validated per listingType before saving. */
    details: { type: Schema.Types.Mixed, default: undefined },
    trailerUrl: { type: String, default: "" },
    refundPolicy: { type: String, default: "" },
    terms: { type: String, default: "" },
    supportContact: { type: String, default: "" },
    publishAt: { type: Date, default: null },
    bookingOpensAt: { type: Date, default: null },
    bookingClosesAt: { type: Date, default: null },
    disabledBy: { type: String, default: null },
    review: {
      submittedAt: { type: Date, default: null },
      reviewedBy: { type: Schema.Types.ObjectId, ref: "User", default: null },
      reviewedAt: { type: Date, default: null },
      comment: { type: String, default: "" },
    },
    reviewHistory: {
      type: [
        {
          _id: false,
          action: String,
          from: String,
          to: String,
          by: { type: Schema.Types.ObjectId, ref: "User" },
          byName: String,
          role: String,
          comment: String,
          at: Date,
        },
      ],
      default: undefined,
    },
    /** Edits to a live listing that wait for admin approval; the live fields stay as approved. */
    pendingChanges: { type: Schema.Types.Mixed, default: undefined },
    cancellationRequest: { type: Schema.Types.Mixed, default: undefined },
  },
  {
    timestamps: true,
  }
);

// const eventSchema = new Schema(
//   {
//     title: {
//       type: String,
//       required: true,
//       trim: true,
//     },
//     description: {
//       type: String,
//       required: true,
//     },
//     showType: {
//       type: String,
//       enum: ["event"],
//       default: "event",
//       immutable: true,
//     },
//     city: {
//       type: String,
//       required: true,
//       trim: true,
//     },
//     venue: {
//       type: String,
//       required: true,
//       trim: true,
//     },
//     venueId: {
//       type: String,
//       default: null,
//     },
//     startDateTime: {
//       type: Date,
//       required: true,
//     },
//     endDateTime: {
//       type: Date,
//     },
//     price: {
//       type: Number,
//       required: true,
//     },
//     totalSeats: {
//       type: Number,
//       required: true,
//     },
//     availableSeats: {
//       type: Number,
//       required: true,
//     },
//     organizer: {
//       type: String,
//       required: true,
//       trim: true,
//     },
//     imageUrl: {
//       type: String,
//       default: "",
//     },
//   },
//   {
//     timestamps: true,
//   }
// );

export default mongoose.model("Event", eventSchema);
