import { requireUser } from "@/lib/auth";
import { generateFollowUpReminders, listReminders } from "@/lib/services/reminders";
import { PageHeader } from "@/components/ui/primitives";
import { ReminderList } from "@/components/reminders/reminder-list";
import { AutoRejectCard } from "@/components/reminders/auto-reject-card";
import { applyAutoStatusRule } from "@/lib/services/auto-reject";

export const dynamic = "force-dynamic";

export default async function RemindersPage() {
  const user = await requireUser();
  await generateFollowUpReminders(user.id);
  // Apply the inactivity rule when Reminders opens.
  await applyAutoStatusRule(user.id);
  const reminders = await listReminders(user.id);

  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader
        title="Reminders"
        description="Follow-up prompts for applications that have gone quiet."
      />
      <ReminderList reminders={JSON.parse(JSON.stringify(reminders))} />

      <div className="mt-6">
        <AutoRejectCard />
      </div>
    </div>
  );
}
