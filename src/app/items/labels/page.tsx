import { guardPage } from "@/lib/request-context.ts";
import { LabelsClient } from "@/components/items/labels-client";

export const dynamic = "force-dynamic";

export default function ItemLabelsPage() {
  guardPage();
  return <LabelsClient />;
}
