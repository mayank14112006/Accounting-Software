export class AccountingError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class UnbalancedJournalError extends AccountingError {
  constructor(totalDebitPaise: number, totalCreditPaise: number) {
    super(
      "UNBALANCED_JOURNAL",
      `Journal entry is unbalanced: total debit (${totalDebitPaise} paise) != total credit (${totalCreditPaise} paise)`,
      400
    );
  }
}

/** YYYY-MM-DD shown as DD/MM/YYYY; anything else is left as it is. */
function ddmmyyyy(iso: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : iso;
}

export class PeriodLockedError extends AccountingError {
  constructor(date: string, fromDate: string, toDate: string) {
    super(
      "PERIOD_LOCKED",
      `Entries dated ${ddmmyyyy(date)} cannot be added, changed or cancelled: the period ${ddmmyyyy(fromDate)} to ${ddmmyyyy(toDate)} is locked.`,
      409
    );
  }
}

export class NotFoundError extends AccountingError {
  constructor(message: string) {
    super("NOT_FOUND", message, 404);
  }
}

export class DuplicateError extends AccountingError {
  constructor(message: string) {
    super("DUPLICATE", message, 409);
  }
}

export class ValidationError extends AccountingError {
  constructor(message: string) {
    super("VALIDATION_ERROR", message, 400);
  }
}

/** The signed-in person is not allowed to do this. */
export class ForbiddenError extends AccountingError {
  constructor(message = "You do not have access to this. Ask the owner if you need it.") {
    super("FORBIDDEN", message, 403);
  }
}

export class ConflictError extends AccountingError {
  constructor(message: string) {
    super("CONFLICT", message, 409);
  }
}
