import Link from "next/link";
import { FEATURE_SWITCH_META, type FeatureSwitches } from "@/lib/customisation/defaults";
import { Button } from "@/components/ui/button";

/**
 * Shown when someone opens the address of a feature that is switched off (from a bookmark, an old
 * link, or by typing it). Says what happened and where to turn it on, instead of "Page not found".
 */
export function SwitchedOff({ feature }: { feature: keyof FeatureSwitches }) {
  const label = FEATURE_SWITCH_META.find((f) => f.key === feature)?.label ?? "This feature";
  return (
    <div className="mx-auto mt-16 max-w-md rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] p-6 text-center">
      <h1 className="text-base font-semibold text-[var(--color-foreground)]">{label} is switched off</h1>
      <p className="mt-2 text-sm text-[var(--color-muted-foreground)]">
        This is switched off. Turn it on in Settings &gt; Customise &gt; Features.
      </p>
      <div className="mt-4 flex justify-center gap-2">
        <Link href="/settings/customise?tab=features">
          <Button size="sm">Open Features</Button>
        </Link>
        <Link href="/">
          <Button size="sm" variant="outline">Back to home</Button>
        </Link>
      </div>
    </div>
  );
}
