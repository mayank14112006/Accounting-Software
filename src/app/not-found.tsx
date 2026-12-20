import Link from "next/link";

export default function NotFound() {
  return (
    <div className="min-h-[60vh] flex flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
      <p className="text-sm text-[var(--color-muted-foreground)]">
        The page you requested does not exist or has been moved.
      </p>
      <Link
        href="/"
        className="text-sm font-medium text-[var(--color-primary)] hover:underline"
      >
        Back to Dashboard
      </Link>
    </div>
  );
}
