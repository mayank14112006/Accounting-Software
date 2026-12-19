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

export class PeriodLockedError extends AccountingError {
  constructor(date: string, fromDate: string, toDate: string) {
    super(
      "PERIOD_LOCKED",
      `Cannot post, alter, or cancel entries dated ${date}; period ${fromDate} to ${toDate} is locked.`,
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

export class ConflictError extends AccountingError {
  constructor(message: string) {
    super("CONFLICT", message, 409);
  }
}
