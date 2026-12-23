import { hasWholeWords } from "./names.ts";

/**
 * What money was spent on or came from, in the words a shopkeeper uses. Each category knows the
 * account it belongs to, so the user never has to pick one. An account that the books do not
 * have yet is added the first time the user approves something in that category.
 */
export interface Category {
  key: string;
  label: string;
  /** "out" = money paid, "in" = money received, "both" = either way. */
  direction: "out" | "in" | "both";
  /** A ledger every new business already has. */
  ledgerCode?: string;
  /** Otherwise the ledger to add, and the group it goes under. */
  newLedger?: { name: string; groupCode: string };
  /** Words that mark a bank line or a bill line as this category. Matched on whole words. */
  keywords: string[];
  /** Offered in the short list of business expenses. */
  expense?: boolean;
}

export const DEFAULT_CATEGORIES: Category[] = [
  { key: "food", label: "Food and refreshments", direction: "out", expense: true, newLedger: { name: "Food & Refreshments", groupCode: "INDIRECT_EXP" },
    keywords: ["zomato", "swiggy", "restaurant", "hotel", "dhaba", "cafe", "bhojnalaya", "sweets", "bakery", "canteen", "tea", "snacks", "caterers", "mess"] },
  { key: "fuel", label: "Fuel", direction: "out", expense: true, newLedger: { name: "Fuel", groupCode: "INDIRECT_EXP" },
    keywords: ["petrol", "diesel", "filling", "fuel", "fuels", "hpcl", "iocl", "bpcl", "indian oil", "indianoil", "bharat petroleum", "hp petrol", "cng", "petroleum", "petrol pump", "service station"] },
  { key: "travel", label: "Travel", direction: "out", expense: true, newLedger: { name: "Travel", groupCode: "INDIRECT_EXP" },
    keywords: ["irctc", "uber", "ola", "redbus", "makemytrip", "toll", "fastag", "rapido", "indigo", "air india", "railway", "goibibo", "yatra", "parking"] },
  { key: "rent", label: "Rent", direction: "out", expense: true, ledgerCode: "RENT", keywords: ["rent", "lease rent", "shop rent", "godown rent"] },
  { key: "electricity", label: "Electricity", direction: "out", expense: true, ledgerCode: "ELECTRICITY",
    keywords: ["electricity", "bijli", "discom", "bses", "tata power", "adani electricity", "msedcl", "mahavitaran", "uppcl", "pvvnl", "bescom", "tneb", "tangedco", "cesc", "torrent power", "jvvnl", "dhbvn", "uhbvn", "pspcl", "wbsedcl", "kseb", "apspdcl", "tsspdcl", "mpeb", "water bill", "jal board"] },
  { key: "phone", label: "Phone and internet", direction: "out", expense: true, newLedger: { name: "Phone & Internet", groupCode: "INDIRECT_EXP" },
    keywords: ["airtel", "jio", "vi", "vodafone", "idea", "bsnl", "recharge", "broadband", "act fibernet", "hathway", "tata play", "dth", "mobile bill", "internet"] },
  { key: "salary", label: "Salary and wages", direction: "out", expense: true, ledgerCode: "SALARIES", keywords: ["salary", "wages", "sal", "stipend", "bonus", "payroll"] },
  { key: "repairs", label: "Repairs", direction: "out", expense: true, newLedger: { name: "Repairs & Maintenance", groupCode: "INDIRECT_EXP" },
    keywords: ["repair", "repairs", "maintenance", "service charge", "amc", "plumber", "electrician", "servicing"] },
  { key: "freight", label: "Freight and courier", direction: "out", expense: true, newLedger: { name: "Freight & Courier", groupCode: "INDIRECT_EXP" },
    keywords: ["freight", "transport", "logistics", "courier", "cargo", "delhivery", "dtdc", "blue dart", "bluedart", "porter", "tempo", "lorry", "roadways", "carriers", "packers", "movers", "ekart", "shiprocket"] },
  { key: "office", label: "Office costs", direction: "out", expense: true, ledgerCode: "OFFICE_EXP", keywords: ["stationery", "stationers", "printing", "xerox", "photocopy", "office", "cleaning", "housekeeping"] },
  { key: "bank_charges", label: "Bank charges", direction: "out", expense: true, ledgerCode: "BANK_CHARGES",
    keywords: ["charges", "chgs", "chrg", "sms chg", "sms charges", "amc chg", "min bal", "minimum balance", "ledger folio", "service tax", "gst on charges", "igst", "cgst", "sgst", "debit card fee", "cheque book", "neft chg", "imps chg", "processing fee", "penal"] },
  { key: "insurance", label: "Insurance", direction: "out", expense: true, newLedger: { name: "Insurance", groupCode: "INDIRECT_EXP" },
    keywords: ["lic", "insurance", "premium", "hdfc ergo", "icici lombard", "star health", "bajaj allianz", "new india assurance", "policy"] },
  { key: "professional", label: "Professional fees", direction: "out", expense: true, newLedger: { name: "Professional Fees", groupCode: "INDIRECT_EXP" },
    keywords: ["ca fees", "audit fees", "chartered accountant", "advocate", "legal", "consultancy", "consultant", "professional fees", "accountant fees", "associates"] },
  { key: "advertising", label: "Advertising", direction: "out", expense: true, newLedger: { name: "Advertising", groupCode: "INDIRECT_EXP" },
    keywords: ["advertisement", "advertising", "google ads", "facebook ads", "meta ads", "justdial", "indiamart", "banner", "flex", "hoarding", "pamphlet"] },
  { key: "shopping", label: "Online shopping", direction: "out", expense: true, ledgerCode: "OFFICE_EXP",
    keywords: ["amazon", "flipkart", "myntra", "meesho", "ajio", "bigbasket", "blinkit", "zepto", "dmart", "jiomart", "nykaa"] },
  { key: "other_expense", label: "Other business expense", direction: "out", expense: true, ledgerCode: "OFFICE_EXP", keywords: [] },

  { key: "walk_in_sales", label: "Walk-in sales (customers I do not track by name)", direction: "in", ledgerCode: "SALES_TAXABLE", keywords: [] },
  { key: "owner_in", label: "Money I put into the business", direction: "in", ledgerCode: "OWNERS_CAPITAL", keywords: [] },
  { key: "owner_out", label: "My personal spending", direction: "out", ledgerCode: "DRAWINGS", keywords: [] },
  { key: "loan_taken", label: "Loan taken", direction: "in", ledgerCode: "UNSECURED_LOAN", keywords: ["loan disb", "loan disbursement", "loan credit"] },
  { key: "loan_repaid", label: "Loan repaid (EMI)", direction: "out", ledgerCode: "UNSECURED_LOAN", keywords: ["emi", "loan", "bajaj finance", "bajaj finserv", "hdb financial", "tata capital", "mahindra finance", "muthoot", "shriram finance", "cholamandalam", "lendingkart", "nach loan"] },
  { key: "loan_interest", label: "Interest paid on a loan", direction: "out", ledgerCode: "INTEREST_PAID", keywords: ["int on loan", "loan interest", "od interest", "cc interest", "interest debit", "int coll"] },
  { key: "loan_given", label: "Loan given to someone", direction: "both", newLedger: { name: "Loans Given", groupCode: "DEPOSITS_ADV" }, keywords: [] },
  { key: "tax_gst", label: "GST paid", direction: "out", newLedger: { name: "GST Paid to Government", groupCode: "DUTIES_TAXES" }, keywords: ["gst", "gstn", "gst payment", "cbic", "gst challan"] },
  { key: "tax_tds", label: "TDS paid", direction: "out", ledgerCode: "TDS_PAYABLE", keywords: ["tds", "tds challan", "oltas"] },
  { key: "tax_income", label: "Income tax paid", direction: "out", ledgerCode: "DRAWINGS", keywords: ["cbdt", "income tax", "advance tax", "self assessment tax", "itd"] },
  { key: "tax_pf", label: "PF or ESI paid", direction: "out", newLedger: { name: "PF & ESI", groupCode: "INDIRECT_EXP" }, keywords: ["epfo", "esic", "provident fund", "pf payment", "esi"] },
  { key: "interest_received", label: "Interest received", direction: "in", ledgerCode: "INTEREST_RECEIVED", keywords: ["interest", "int pd", "int paid", "int cr", "sb int", "interest credit", "credit interest", "fd interest"] },
  { key: "fixed_deposit", label: "Fixed deposit made or matured", direction: "both", newLedger: { name: "Fixed Deposits", groupCode: "DEPOSITS_ADV" }, keywords: ["fd", "fixed deposit", "term deposit", "tdr", "fd booked", "fd closure", "fd maturity"] },
  { key: "card_settlement", label: "Card machine or UPI collection", direction: "in", ledgerCode: "SALES_TAXABLE", keywords: ["paytm settlement", "phonepe settlement", "pos settlement", "card settlement", "mswipe", "pine labs", "razorpay", "bharatpe", "merchant settlement", "tid", "mid"] },
  { key: "cash_withdrawn", label: "Cash withdrawn", direction: "out", ledgerCode: "CASH", keywords: ["atm", "atw", "cash withdrawal", "cash wdl", "self", "awb", "nwd", "cash paid"] },
  { key: "cash_deposited", label: "Cash deposited", direction: "in", ledgerCode: "CASH", keywords: ["cash deposit", "cash dep", "by cash", "cdm", "bna"] },
  { key: "own_transfer", label: "Transfer between my own accounts", direction: "both", keywords: [] },
  { key: "equipment", label: "Equipment I keep", direction: "out", ledgerCode: "OFFICE_EQUIP", keywords: ["laptop", "computer", "printer", "machine", "machinery", "furniture", "chair", "table", "almirah", "air conditioner", "refrigerator", "fridge", "inverter", "ups", "camera", "cctv", "scanner", "weighing scale", "generator"] },
  { key: "staff_advance", label: "Advance given to staff", direction: "out", newLedger: { name: "Staff Advances", groupCode: "DEPOSITS_ADV" }, keywords: [] },
  { key: "reversal", label: "A payment that was returned or reversed", direction: "both", newLedger: { name: "Returned and Reversed Payments", groupCode: "DEPOSITS_ADV" }, keywords: [] },
  { key: "not_sure", label: "Not sure, decide later", direction: "both", ledgerCode: "SUSPENSE", keywords: [] },
];

export const EXPENSE_CATEGORY_KEYS = DEFAULT_CATEGORIES.filter((c) => c.expense).map((c) => c.key);

/** The first category whose keyword appears in the text as whole words, for money going that way. */
export function categoryFromKeywords(
  text: string,
  direction: "out" | "in",
  categories: readonly Category[] = DEFAULT_CATEGORIES,
  only?: readonly string[]
): Category | null {
  let best: { c: Category; len: number } | null = null;
  for (const c of categories) {
    if (only && !only.includes(c.key)) continue;
    if (c.direction !== "both" && c.direction !== direction) continue;
    for (const k of c.keywords) {
      // The longest keyword wins, so "loan interest" beats "loan" and "fd interest" beats "interest".
      if (hasWholeWords(text, k) && (!best || k.length > best.len)) best = { c, len: k.length };
    }
  }
  return best?.c ?? null;
}

export function categoryByKey(key: string, categories: readonly Category[] = DEFAULT_CATEGORIES): Category | null {
  return categories.find((c) => c.key === key) ?? null;
}
