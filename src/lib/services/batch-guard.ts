/**
 * Batches, expiry dates, godowns and serial numbers used to be checked here, each with its own
 * rules. They are now ordinary tracked fields (jobs: lot, piece, place) and are checked in one
 * place for every route: `src/lib/accounting/tracked.ts`.
 */
export { ExpiredLotError as ExpiredBatchError } from "../accounting/tracked.ts";
