export const parseShowDateTime = (date, slot) => {
  // Accepts "07:30 PM", "07:30 pm" and narrow or non-breaking spaces.
  const [, hourText, minuteText, meridiem] =
    String(slot || "").match(/^\s*(\d{1,2}):(\d{2})\s*([ap])?/i) || [];
  const modifier = meridiem ? `${meridiem.toUpperCase()}M` : "";
  let hours = Number(hourText);
  const minutes = Number(minuteText);

  if (modifier === "PM" && hours !== 12) {
    hours += 12;
  }

  if (modifier === "AM" && hours === 12) {
    hours = 0;
  }

  const dateObj = new Date(date);
  dateObj.setHours(hours, minutes, 0, 0);

  return dateObj;
};