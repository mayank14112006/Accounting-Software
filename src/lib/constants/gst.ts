export interface IndianState {
  code: string;
  name: string;
}

export const INDIAN_STATES: readonly IndianState[] = [
  { code: "01", name: "Jammu and Kashmir" },
  { code: "02", name: "Himachal Pradesh" },
  { code: "03", name: "Punjab" },
  { code: "04", name: "Chandigarh" },
  { code: "05", name: "Uttarakhand" },
  { code: "06", name: "Haryana" },
  { code: "07", name: "Delhi" },
  { code: "08", name: "Rajasthan" },
  { code: "09", name: "Uttar Pradesh" },
  { code: "10", name: "Bihar" },
  { code: "11", name: "Sikkim" },
  { code: "12", name: "Arunachal Pradesh" },
  { code: "13", name: "Nagaland" },
  { code: "14", name: "Manipur" },
  { code: "15", name: "Mizoram" },
  { code: "16", name: "Tripura" },
  { code: "17", name: "Meghalaya" },
  { code: "18", name: "Assam" },
  { code: "19", name: "West Bengal" },
  { code: "20", name: "Jharkhand" },
  { code: "21", name: "Odisha" },
  { code: "22", name: "Chhattisgarh" },
  { code: "23", name: "Madhya Pradesh" },
  { code: "24", name: "Gujarat" },
  { code: "26", name: "Dadra and Nagar Haveli and Daman and Diu" },
  { code: "27", name: "Maharashtra" },
  { code: "29", name: "Karnataka" },
  { code: "30", name: "Goa" },
  { code: "31", name: "Lakshadweep" },
  { code: "32", name: "Kerala" },
  { code: "33", name: "Tamil Nadu" },
  { code: "34", name: "Puducherry" },
  { code: "35", name: "Andaman and Nicobar Islands" },
  { code: "36", name: "Telangana" },
  { code: "37", name: "Andhra Pradesh" },
  { code: "38", name: "Ladakh" },
] as const;

/** Active default Indian GST slab rates stored in basis points (18% = 1800) */
export const DEFAULT_ACTIVE_GST_RATE_BPS = [0, 25, 300, 500, 1800, 4000] as const;

/** Legacy GST slabs kept selectable for older documents */
export const LEGACY_GST_RATE_BPS = [1200, 2800] as const;

/** All recognized GST slab rates (active + legacy) */
export const GST_RATE_BPS_OPTIONS = [0, 25, 300, 500, 1200, 1800, 2800, 4000] as const;

export const DEFAULT_UNITS = [
  { code: "NOS", name: "Numbers", decimalPlaces: 0 },
  { code: "PCS", name: "Pieces", decimalPlaces: 0 },
  { code: "KG", name: "Kilograms", decimalPlaces: 3 },
  { code: "GM", name: "Grams", decimalPlaces: 0 },
  { code: "LTR", name: "Litres", decimalPlaces: 3 },
  { code: "MTR", name: "Metres", decimalPlaces: 2 },
  { code: "BOX", name: "Box", decimalPlaces: 0 },
  { code: "DOZ", name: "Dozen", decimalPlaces: 0 },
  { code: "PKT", name: "Packet", decimalPlaces: 0 },
  { code: "SET", name: "Set", decimalPlaces: 0 },
  { code: "BAG", name: "Bag", decimalPlaces: 0 },
  { code: "HR", name: "Hours", decimalPlaces: 2 },
] as const;
