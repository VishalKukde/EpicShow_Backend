import mongoose from "mongoose";
import bcrypt from "bcryptjs";

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },

    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },

    password: {
      type: String,
      required: true,
      minlength: 6,
      select: false,
    },

    phone: {
      type: String,
      trim: true,
    },

    avatar: {
      type: String,
    },

    status: {
      type: String,
      enum: ["Active", "Suspended", "Deactivated"],
      default: "Active",
    },

    role: {
      type: String,
      enum: ["user", "organizer", "admin"],
      default: "user",
    },

    membership: {
      type: String,
      enum: ["free", "pro"],
      default: "free",
    },

    walletBalance: {
      type: Number,
      default: 0,
    },

    preferences: {
      darkMode: { type: Boolean, default: false },
      notifications: { type: Boolean, default: false },
      // Show and train reminders, about 3 hours before start.
      bookingReminders: { type: Boolean, default: true },
      seat: {
        movieSeat: {
          type: String,
          enum: ["front", "middle", "back"],
          default: "middle",
        },
        sportSeat: {
          type: String,
          enum: ["field_side", "center_view", "covered_upper"],
          default: "center_view",
        },
        trainSeat: {
          type: String,
          enum: ["window", "lower_berth", "aisle"],
          default: "window",
        },
        flightSeat: {
          type: String,
          enum: ["window", "aisle", "extra_legroom"],
          default: "window",
        },
      },
      payment: {
        preferredMethod: {
          type: String,
          enum: ["card", "upi", "wallet"],
          default: "card",
        },

        lastUsedMethod: {
          type: String,
          enum: ["card", "upi", "wallet"],
          default: "card",
        },

        disabledMethods: {
          card: { type: Boolean, default: false },
          upi: { type: Boolean, default: false },
          wallet: { type: Boolean, default: false },
        },
      }
    },

    rewardPoints: {
      type: Number,
      default: 0,
      min: 0
    },

    lastLogin: Date,

    /**
     * Second factor for admin sign-in (TOTP / Microsoft Authenticator).
     *
     * The secret is AES-256-GCM encrypted and never selected by default, so a
     * stray query cannot leak it.
     */
    adminTotp: {
      secret: { type: String, default: null, select: false },
      enabled: { type: Boolean, default: false },
      /** Time step of the last accepted code — blocks replay of the same code. */
      lastTimeStep: { type: Number, default: 0, select: false },
      failedAttempts: { type: Number, default: 0, select: false },
      lockedUntil: { type: Date, default: null, select: false },
      activatedAt: { type: Date, default: null },
    },

    refreshToken: String,

    // Password reset: only the SHA-256 of the mailed token is stored.
    passwordResetTokenHash: { type: String, select: false },
    passwordResetExpires: { type: Date, select: false },

    // Refer a friend. No defaults: the sparse unique index needs the code absent.
    referralCode: { type: String },
    referredBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    referralRewardStatus: { type: String, enum: ["pending", "awaiting", "rewarded", "ineligible"] },
    // The booking being waited on while "awaiting"; paid once it has started.
    referralBookingId: { type: String },
    referralBookingCategory: { type: String },
    referralDueAt: { type: Date },
    referralReleasedAt: { type: Date },
    referralRewardAmount: { type: Number },
    referralRewardedAt: { type: Date },

    tokenVersion: {
      type: Number,
      default: 0,
      min: 0,
    },
  },
  { timestamps: true }
);

// Index
userSchema.index({ email: 1 });
userSchema.index({ referralCode: 1 }, { unique: true, sparse: true });
userSchema.index({ referredBy: 1 }, { sparse: true });
userSchema.index({ passwordResetTokenHash: 1 }, { sparse: true });

// Hash password
userSchema.pre("save", async function () {
  if (!this.isModified("password")) return;
  this.password = await bcrypt.hash(this.password, 12);
});

// Compare password
userSchema.methods.comparePassword = async function (candidatePassword) {
  return bcrypt.compare(candidatePassword, this.password);
};

// Hide sensitive fields
userSchema.set("toJSON", {
  transform: function (doc, ret) {
    delete ret.password;
    delete ret.refreshToken;
    delete ret.tokenVersion;
    delete ret.__v;
    return ret;
  },
});

export default mongoose.model("User", userSchema);
