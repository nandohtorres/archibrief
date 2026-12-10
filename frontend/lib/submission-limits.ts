// Mirrors the public admission limits in backend/shared/uploads.py,
// backend/shared/review_limits.py, and backend/lambdas/submit_review/handler.py.
export const MAX_ARCHIVE_MB = 20;
export const MAX_ARCHIVE_BYTES = MAX_ARCHIVE_MB * 1024 * 1024;
export const MAX_REVIEW_DECLARATIONS = 50;
export const MAX_WORKLOAD_BRIEF_LENGTH = 4000;
export const ARCHIVE_SIZE_MESSAGE = `Choose a non-empty Terraform archive up to ${MAX_ARCHIVE_MB} MB.`;
