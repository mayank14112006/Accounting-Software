import { guardPage } from "@/lib/request-context.ts";
import { TeamClient } from "@/components/team/team-client";

export const dynamic = "force-dynamic";

export default function TeamPage() {
  guardPage();
  return <TeamClient />;
}
