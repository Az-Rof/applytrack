import { Suspense } from "react";
import { AccountEmailActionForm } from "@/components/auth/account-email-forms";

export const metadata = { title: "Account email — ApplyTrack" };

export default function AccountEmailActionPage() {
  return (
    <div className="flex min-h-[80vh] items-center justify-center px-4">
      <Suspense>
        <AccountEmailActionForm />
      </Suspense>
    </div>
  );
}
