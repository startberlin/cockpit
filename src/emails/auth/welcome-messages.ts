import SignInInstructionsEmail from "./signin-instructions";
import StartCockpitEnabledEmail from "./start-cockpit-enabled";

const from = "START Berlin <no-reply@notification.cockpit.start-berlin.com>";

export function signInMessage(
  profile: { firstName: string; companyEmail: string; personalEmail: string },
  initialPassword: string,
) {
  return {
    from,
    to: profile.personalEmail,
    subject: "Welcome to START Berlin — your sign-in details",
    react: SignInInstructionsEmail({
      firstName: profile.firstName,
      companyEmail: profile.companyEmail,
      initialPassword,
    }),
  };
}

export function cockpitAccessMessage(profile: {
  firstName: string;
  companyEmail: string;
}) {
  return {
    from,
    to: profile.companyEmail,
    subject: "Your START Cockpit access is ready",
    react: StartCockpitEnabledEmail({ firstName: profile.firstName }),
  };
}
