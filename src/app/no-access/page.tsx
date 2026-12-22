import Link from "next/link";
import { ShieldAlert } from "lucide-react";

export const dynamic = "force-dynamic";

/** Shown when a signed-in person opens a screen they have not been given. */
export default function NoAccessPage() {
  return (
    <div className="mx-auto max-w-md py-16 text-center space-y-3">
      <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-[var(--color-surface-muted)] text-[var(--color-muted-foreground)]">
        <ShieldAlert className="h-5 w-5" />
      </div>
      <h1 className="text-lg font-semibold">You do not have access to this screen</h1>
      <p className="text-sm text-[var(--color-muted-foreground)]">
        Your sign-in does not include it. Use the menu to open a screen you have, or ask the owner to give you access.
      </p>
      <p className="text-sm">
        <Link href="/login" className="text-[var(--color-primary)] hover:underline">
          Sign in as someone else
        </Link>
      </p>
    </div>
  );
}
