import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center rounded-[6px] px-2 py-0.5 text-xs font-medium border",
  {
    variants: {
      variant: {
        neutral: "bg-[var(--color-surface-muted)] text-[var(--color-muted-foreground)] border-[var(--color-border)]",
        primary: "bg-[var(--color-primary-soft)] text-[var(--color-primary)] border-[#bfd9df]",
        success: "bg-[var(--color-success-soft)] text-[var(--color-success)] border-[#bbf7d0]",
        warning: "bg-[var(--color-warning-soft)] text-[var(--color-warning)] border-[#fde68a]",
        danger: "bg-[var(--color-danger-soft)] text-[var(--color-danger)] border-[#fecaca]",
      },
    },
    defaultVariants: {
      variant: "neutral",
    },
  }
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}
