"use client";

import * as React from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function LoginClient({
  needsSetup,
  hasTeam = false,
  businessName,
}: {
  needsSetup: boolean;
  /** True when team members exist, so a sign-in name can be typed. */
  hasTeam?: boolean;
  businessName: string;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const nextPath = searchParams.get("next") || "/";

  const [password, setPassword] = React.useState("");
  const [username, setUsername] = React.useState("");
  const [confirmPassword, setConfirmPassword] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (needsSetup) {
      if (password.length < 6) {
        setError("Choose a password of at least 6 characters.");
        return;
      }
      if (password !== confirmPassword) {
        setError("Both passwords must match.");
        return;
      }
    }

    setBusy(true);
    try {
      const endpoint = needsSetup ? "/api/auth/setup" : "/api/auth/login";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(needsSetup ? { password } : { password, username: username.trim() || null }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Could not sign in.");
        return;
      }
      const wanted = nextPath.startsWith("/") && !nextPath.startsWith("/login") ? nextPath : "/";
      // A team member without the dashboard starts on their own first screen.
      const target = wanted === "/" && typeof data.home === "string" ? data.home : wanted;
      router.replace(target);
      router.refresh();
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-[var(--color-background)] p-4">
      <Card className="w-full max-w-sm">
        <CardHeader className="space-y-1 text-center">
          <div className="mx-auto mb-2 flex h-10 w-10 items-center justify-center rounded-full bg-[var(--color-primary-soft)] text-[var(--color-primary)]">
            <Lock className="h-5 w-5" />
          </div>
          <CardTitle className="text-lg font-semibold text-[var(--color-foreground)]">
            {needsSetup ? "Set Owner Password" : "Sign In"}
          </CardTitle>
          <p className="text-xs text-[var(--color-muted-foreground)]">
            {needsSetup
              ? `Protect ${businessName} books before starting.`
              : hasTeam
                ? `Sign in to ${businessName}.`
                : `Enter the owner password for ${businessName}.`}
          </p>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-3">
            {error && (
              <div className="rounded-[6px] border border-[#fecaca] bg-[var(--color-danger-soft)] px-3 py-2 text-xs text-[var(--color-danger)]">
                {error}
              </div>
            )}
            {!needsSetup && hasTeam && (
              <div className="space-y-1">
                <Label htmlFor="login-username">Sign-in name</Label>
                <Input
                  id="login-username"
                  autoComplete="username"
                  placeholder="Leave empty if you are the owner"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                />
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor="owner-password">Password</Label>
              <Input
                id="owner-password"
                type="password"
                autoFocus
                required
                autoComplete={needsSetup ? "new-password" : "current-password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            {needsSetup && (
              <div className="space-y-1">
                <Label htmlFor="owner-password-confirm">Confirm Password</Label>
                <Input
                  id="owner-password-confirm"
                  type="password"
                  required
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                />
              </div>
            )}
            <Button type="submit" className="w-full" disabled={busy}>
              {busy
                ? "Please wait…"
                : needsSetup
                  ? "Set Password & Continue"
                  : "Sign In"}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
