import { redirect } from "next/navigation";
import { getCurrentUser } from "@/db/user";
import {
  getOnboardingPath,
  getOnboardingProgress,
} from "@/schema/onboarding-progress";

export default async function OnboardingRoot() {
  const user = await getCurrentUser();

  if (!user) {
    return redirect("/auth");
  }

  redirect(getOnboardingPath(getOnboardingProgress(user)));
}
