import Link from "next/link";
import { requireUser } from "@/lib/auth";
import { PortabilityPanel } from "@/components/applications/portability-panel";
import { PageHeader } from "@/components/ui/primitives";

export const dynamic = "force-dynamic";

export default async function PortabilityPage() {
  await requireUser();
  return <div>
    <PageHeader title="Import & export" description="Move your applications in and out of ApplyTrack." actions={<Link href="/applications" className="btn-secondary">Back to applications</Link>} />
    <PortabilityPanel />
  </div>;
}
