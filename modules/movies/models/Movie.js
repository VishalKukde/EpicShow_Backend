import mongoose, { Schema } from "mongoose";

const movieSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true
    },

    description: {
      type: String,
      required: true
    },

    genre: {
      type: [String],
      required: true
    },

    imageUrl: {
      type: String,
      required: true
    },

    // Wide (landscape) artwork used by the home hero
    backdropUrl: {
      type: String
    },

    // YouTube watch URL, validated on create
    trailerUrl: {
      type: String
    },

    language: {
      type: String,
      required: true,
      uppercase: true
    },

    runtimeMinutes: {
      type: Number,
      required: true
    },

    rating: {
      type: Number,
      required:true
    },

    avg_rating: {
      type: Number,
      default: 0,
      min: 0,
    },

    total_reviews: {
      type: Number,
      default: 0,
      min: 0,
    },

    releaseDate: {
      type: Date
    }
  },
  {
    timestamps: true
  }
);

export default mongoose.model("Movies", movieSchema);
