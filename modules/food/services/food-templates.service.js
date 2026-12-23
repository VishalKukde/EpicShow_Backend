import FoodTemplate from "../models/FoodTemplate.js";

// [seedKey, name, category, price in rupees, description]
const DEFAULTS = [
  ["popcorn-salted-regular", "Salted Popcorn (Regular)", "popcorn", 180, "Classic salted popcorn, regular tub."],
  ["popcorn-salted-large", "Salted Popcorn (Large)", "popcorn", 260, "Classic salted popcorn, large tub."],
  ["popcorn-caramel-regular", "Caramel Popcorn (Regular)", "popcorn", 220, "Sweet caramel-coated popcorn."],
  ["popcorn-caramel-large", "Caramel Popcorn (Large)", "popcorn", 300, "Sweet caramel-coated popcorn, large tub."],
  ["popcorn-cheese", "Cheese Popcorn", "popcorn", 240, "Popcorn tossed in cheese seasoning."],
  ["popcorn-peri-peri", "Peri Peri Popcorn", "popcorn", 240, "Spicy peri peri popcorn."],

  ["snack-nachos-cheese", "Nachos with Cheese Dip", "snacks", 220, "Crisp tortilla chips with warm cheese dip."],
  ["snack-nachos-salsa", "Nachos with Salsa", "snacks", 200, "Tortilla chips with tangy salsa."],
  ["snack-fries", "French Fries", "snacks", 160, "Golden salted fries."],
  ["snack-peri-fries", "Peri Peri Fries", "snacks", 180, "Fries with peri peri seasoning."],
  ["snack-samosa", "Samosa (2 pcs)", "snacks", 90, "Two crisp potato samosas with chutney."],
  ["snack-nuggets", "Veg Nuggets (6 pcs)", "snacks", 190, "Crumb-fried veg nuggets with dip."],

  ["meal-veg-burger", "Veg Burger", "meals", 200, "Crispy veg patty with lettuce and sauce."],
  ["meal-cheese-sandwich", "Grilled Cheese Sandwich", "meals", 170, "Grilled sandwich with melted cheese."],
  ["meal-veg-puff", "Veg Puff", "meals", 70, "Flaky baked puff with spiced vegetables."],
  ["meal-hot-dog", "Hot Dog", "meals", 190, "Sausage in a soft bun with sauces."],
  ["meal-pizza-slice", "Pizza Slice", "meals", 170, "Freshly baked cheese pizza slice."],

  ["dessert-brownie", "Chocolate Brownie", "desserts", 140, "Warm fudgy brownie."],
  ["dessert-ice-cream-cup", "Ice Cream Cup", "desserts", 110, "Vanilla, chocolate or strawberry."],
  ["dessert-choco-bar", "Chocolate Bar", "desserts", 60, "Assorted chocolate bar."],

  ["combo-popcorn-2-drinks", "Combo: Popcorn + 2 Drinks", "combo", 450, "1 large popcorn and 2 soft drinks."],
  ["combo-popcorn-drink", "Combo: Popcorn + Drink", "combo", 320, "1 regular popcorn and 1 soft drink."],
  ["combo-nachos-drink", "Combo: Nachos + Drink", "combo", 330, "1 nachos with dip and 1 soft drink."],
  ["combo-family", "Family Combo", "combo", 799, "2 large popcorn, 4 soft drinks and 1 fries."],

  ["drink-cola-500", "Cola 500 ml", "drinks", 120, "Chilled cola."],
  ["drink-lemon-soda-500", "Lemon Soda 500 ml", "drinks", 120, "Chilled lemon-lime soda."],
  ["drink-orange-500", "Orange Drink 500 ml", "drinks", 120, "Chilled orange soft drink."],
  ["drink-cola-large", "Cola Large 750 ml", "drinks", 160, "Large chilled cola."],
  ["drink-water", "Packaged Water 500 ml", "drinks", 40, "Packaged drinking water."],
  ["drink-iced-tea", "Iced Tea", "drinks", 130, "Lemon iced tea."],
  ["drink-cold-coffee", "Cold Coffee", "drinks", 150, "Creamy chilled coffee."],
  ["drink-milkshake", "Chocolate Milkshake", "drinks", 180, "Thick chocolate milkshake."],
  ["drink-fresh-lime", "Fresh Lime Soda", "drinks", 100, "Sweet or salted lime soda."],
  ["drink-tea", "Hot Tea", "drinks", 60, "Masala chai."],
  ["drink-coffee", "Hot Coffee", "drinks", 80, "Freshly brewed coffee."],
];

let seeded = false;

/** Adds any built-in template that is missing. Existing (even edited) ones are never touched. */
export const ensureDefaultTemplates = async () => {
  if (seeded) return;
  await FoodTemplate.bulkWrite(
    DEFAULTS.map(([seedKey, name, category, rupees, description]) => ({
      updateOne: {
        filter: { seedKey },
        update: { $setOnInsert: { seedKey, name, category, description, suggestedPrice: rupees * 100, isActive: true } },
        upsert: true,
      },
    })),
    { ordered: false }
  );
  seeded = true;
};

export const serializeTemplate = (t, added = false) => ({
  id: String(t._id),
  name: t.name,
  description: t.description || "",
  category: t.category,
  suggestedPrice: Number((t.suggestedPrice / 100).toFixed(2)),
  image: t.image || "",
  isActive: t.isActive !== false,
  added,
});
