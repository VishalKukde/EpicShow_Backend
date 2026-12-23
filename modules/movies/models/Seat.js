import mongoose from "mongoose";

const SeatSchema = new mongoose.Schema({
  name: {
    type: String, // "PVR", "INOX", "Cinepolis"
    required: true,
  },
   
  cinemaId:{
  type: String,
  required: true,
  unique: true
  },

  // The organizer company that runs this theatre's food counter. Set by an admin.
  organizationId: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", default: null, index: true },
  // Admin switch for food ordering at this theatre.
  foodEnabled: { type: Boolean, default: true },
  foodDisabledReason: { type: String, default: "" },

  // Set once an admin saves the layout; until then the legacy rules apply.
  customized: { type: Boolean, default: false },
  columns: { type: Number },
  aisles: { type: [Number], default: [] },

  // 💺 Seat layout for this cinema
  seats: [
    {
      row: {
        type: String, // A, B, C...
        required: true,
      },

      seats: [
        {
          seatId: {
            type: String, // A1, A2, B1...
            required: true,
          },

          number: {
            type: String, // "1", "2", "3"
            required: true,
          },

          price: {
            type: Number,
            required: true,
          },

          // Grid column, so gaps stay where the admin put them
          col: { type: Number },
        }
      ]
    }
  ]
});

export default mongoose.model("Seat_Layout", SeatSchema);