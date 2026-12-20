import assert from "node:assert/strict";
import { it } from "node:test";
import { render } from "react-email";

process.env.NEXT_PUBLIC_COCKPIT_URL ??= "https://cockpit.example.com";

const props = {
  recipientName: "Alex",
  effectiveDate: "17 Nov 2026",
  cockpitUrl: "https://cockpit.example.com/membership",
};

it("confirms that email resumes when a member returns", async () => {
  const { ParticipationChangeEmail } = await import("./participation-change");
  const text = await render(
    <ParticipationChangeEmail {...props} paused={false} />,
    {
      plainText: true,
    },
  );
  assert.match(text, /Your participation at START Berlin is resumed/i);
  assert.match(text, /receive Cockpit emails again/i);
  assert.match(text, /Google Groups/i);
  assert.match(text, /17 Nov 2026/);
});

it("sends department leads a separate participation update", async () => {
  const { ParticipationChangeEmail } = await import("./participation-change");
  const text = await render(
    <ParticipationChangeEmail {...props} memberName="Jamie Example" paused />,
    { plainText: true },
  );
  assert.match(text, /Jamie Example's participation is paused/i);
  assert.match(text, /Open people directory/i);
  assert.doesNotMatch(text, /membership dues/i);
});
