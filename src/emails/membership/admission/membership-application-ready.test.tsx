import assert from "node:assert/strict";
import { it } from "node:test";
import { render } from "react-email";

process.env.NEXT_PUBLIC_COCKPIT_URL ??= "https://cockpit.example.invalid";

it("explains the board invitation in both the first email and its reminders", async () => {
  const { default: ApplicationReady } = await import(
    "./membership-application-ready"
  );
  for (const needsProfile of [false, true]) {
    for (const isReminder of [false, true]) {
      const email = (
        <ApplicationReady
          firstName="Alex"
          applicationUrl="https://cockpit.example.invalid/membership"
          needsProfile={needsProfile}
          isReminder={isReminder}
        />
      );
      const text = (await render(email, { plainText: true })).replace(
        /\s+/g,
        " ",
      );
      assert.match(
        text,
        /the board invited you to apply for START Berlin membership/,
      );
      assert.doesNotMatch(text, /you're a member of START Berlin/i);
    }
  }
});
