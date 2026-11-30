import { PageHeader } from "@/components/ui/primitives";
import { requireUser } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function SyncPage() {
  await requireUser();
  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader
        title="Sync Applications"
        description="Sync your applications from the ApplyTrack browser extension."
      />
      <div className="space-y-4">
        <section className="card space-y-2 p-5 sm:p-6">
          <h2 className="font-semibold text-slate-900">JobStreet Indonesia</h2>
          <p className="text-sm leading-relaxed text-slate-600">
            Sign in to JobStreet and the ApplyTrack extension in the same browser.
            With a JobStreet tab active, press Sync JobStreet in the extension.
            It opens or refreshes My Activity → Applied Jobs and loads your history.
          </p>
          <p className="text-sm leading-relaxed text-slate-600">
            If you applied on a company website, return to the JobStreet listing and
            use Capture this job to confirm you submitted your application.
          </p>
        </section>
        <section className="card space-y-2 p-5 sm:p-6">
          <h2 className="font-semibold text-slate-900">Glints</h2>
          <p className="text-sm leading-relaxed text-slate-600">
            With a signed-in Glints tab active, open the ApplyTrack extension
            and press Sync Glints.
          </p>
        </section>
      </div>

    </div>
  );
}
