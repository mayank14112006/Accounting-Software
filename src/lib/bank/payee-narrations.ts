/**
 * Real bank narrations and what a person reads in them. This list is the test for the payee
 * reader and is meant to grow: when a statement shows a shape that is read wrongly, add the line
 * here with the right answer, then fix the reader.
 */
export const PAYEE_NARRATIONS: Array<{ text: string; channel: string; name: string | null; upiId?: string; ifsc?: string; reference?: string }> = [
  // fixtures/
  { text: "UPI/CR/612345678901/SHREE GANESH TRADERS/okicici", channel: "upi", name: "SHREE GANESH TRADERS", reference: "612345678901" },
  { text: "NEFT DR-SBIN0001234-OKHLA PROPERTIES-RENT NOV", channel: "neft", name: "OKHLA PROPERTIES", ifsc: "SBIN0001234" },
  { text: "IMPS-612345679999-HINDUSTAN WHOLESALE HUB", channel: "imps", name: "HINDUSTAN WHOLESALE HUB", reference: "612345679999" },
  { text: "CHQ DEP - BHARAT HARDWARE MART", channel: "cheque", name: "BHARAT HARDWARE MART" },
  { text: "ATM WDL-SELF OKHLA PHASE II", channel: "atm", name: null },
  { text: "SMS CHGS OCT 2026 + GST", channel: "charges", name: null },
  { text: "UPI/CR/612345680011/UNKNOWN CUSTOMER 42", channel: "upi", name: "UNKNOWN CUSTOMER 42" },
  { text: "NEFT CR-HDFC0000999-APEX ENTERPRISES", channel: "neft", name: "APEX ENTERPRISES", ifsc: "HDFC0000999" },
  { text: "INT.PD:01-08-2026 TO 31-10-2026", channel: "interest", name: null },
  { text: "IMPS/CR/SURYA TRADING CO", channel: "imps", name: "SURYA TRADING CO" },
  { text: "NEFT CR-APEX ENTERPRISES-INV001", channel: "neft", name: "APEX ENTERPRISES" },
  { text: "IMPS-HINDUSTAN WHOLESALE HUB", channel: "imps", name: "HINDUSTAN WHOLESALE HUB" },
  { text: "BANK CHARGES NEFT", channel: "charges", name: null },
  { text: "UPI/BHARAT HARDWARE MART/PAY", channel: "upi", name: "BHARAT HARDWARE MART" },
  { text: "CLG/EVEREST PAINTS & CHEM", channel: "cheque", name: "EVEREST PAINTS & CHEM" },
  { text: "ATM CASH WITHDRAWAL SELF", channel: "atm", name: null },
  { text: "UPI/KAVERI RETAIL STORE/1234", channel: "upi", name: "KAVERI RETAIL STORE" },
  { text: "BY TRANSFER-UPI/CR/61110001/SHREE GANESH TRADERS", channel: "upi", name: "SHREE GANESH TRADERS" },
  { text: "CREDIT INTEREST", channel: "interest", name: null },
  // The shapes named in the round 5 note
  { text: "UPI/DR/402112345678/ZOMATO/HDFC/zomato@hdfcbank", channel: "upi", name: "ZOMATO", upiId: "zomato@hdfcbank", reference: "402112345678" },
  { text: "UPI/CR/402198765432/RAMESH KUMAR/SBIN/ramesh.kumar@oksbi", channel: "upi", name: "RAMESH KUMAR", upiId: "ramesh.kumar@oksbi" },
  { text: "UPI-RAMESH KUMAR-ramesh.kumar@oksbi-402198765432-PAYMENT", channel: "upi", name: "RAMESH KUMAR", upiId: "ramesh.kumar@oksbi", reference: "402198765432" },
  { text: "UPI-SWIGGY-swiggy.rzp@icici-ICIC0000001-412300001111-Order", channel: "upi", name: "SWIGGY", upiId: "swiggy.rzp@icici", ifsc: "ICIC0000001" },
  { text: "IMPS/412398761234/HDFC0000123/HINDUSTAN WHOLESALE HUB/INV 42", channel: "imps", name: "HINDUSTAN WHOLESALE HUB", ifsc: "HDFC0000123", reference: "412398761234" },
  { text: "IMPS/412398761299/**/ANIL KUMAR VERMA/advance", channel: "imps", name: "ANIL KUMAR VERMA" },
  { text: "NEFT SBINN52026040207265132 FUTURA POLYMERS LTD", channel: "neft", name: "FUTURA POLYMERS LTD", reference: "SBINN52026040207265132" },
  { text: "NEFT-SBIN0001234-FUTURA POLYMERS LTD-N092260000123456", channel: "neft", name: "FUTURA POLYMERS LTD", ifsc: "SBIN0001234" },
  { text: "RTGS CR-UTIB0000456-MEHTA STEEL INDUSTRIES-UTIBR52026041500012345", channel: "rtgs", name: "MEHTA STEEL INDUSTRIES", ifsc: "UTIB0000456" },
  { text: "ACH D- LIC OF INDIA-1234567890", channel: "ach", name: "LIC OF INDIA" },
  { text: "NACH DR BAJAJ FINANCE LTD 000012345678", channel: "ach", name: "BAJAJ FINANCE LTD" },
  { text: "POS 412356XXXXXX7890 HP PETROL PUMP SHIVAJI NAGAR", channel: "card", name: "HP PETROL PUMP SHIVAJI NAGAR" },
  { text: "POS/INDIAN OIL FILLING STN/PUNE/120426", channel: "card", name: "INDIAN OIL FILLING STN" },
  { text: "CHQ PAID-MICR CLG-GUPTA WHOLESALE MART", channel: "cheque", name: "GUPTA WHOLESALE MART" },
  { text: "CASH DEPOSIT BY SELF", channel: "cash", name: null },
  { text: "ATW/4123XXXXXX7890/S1ANPU01/PUNE", channel: "atm", name: null },
  { text: "UPI/DR/402155554444/HOTEL SAI PALACE/PUNB/saipalace@ybl", channel: "upi", name: "HOTEL SAI PALACE", upiId: "saipalace@ybl" },
  { text: "UPI/CR/402166667777/NA/YESB/9876543210@ybl", channel: "upi", name: null, upiId: "9876543210@ybl" },
  { text: "MMT/IMPS/412377778888/Salary/RAJU DRIVER/HDFC0001111", channel: "imps", name: "RAJU DRIVER", ifsc: "HDFC0001111" },
];
