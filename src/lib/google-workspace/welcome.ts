import "server-only";
import { Common } from "googleapis";
import { env } from "@/env";
import { generateRandomPassword } from "@/lib/crypto";
import { getDirectoryClient } from "./directory";

export interface WelcomeProfile {
  firstName: string;
  lastName: string;
  companyEmail: string;
  personalEmail: string;
}

export class WorkspaceAddressTaken extends Error {
  constructor() {
    super("This START address is already in use in Google Workspace.");
  }
}

const invitationMarker = "cockpit-invitation";

export async function createWelcomeAccount(
  profile: WelcomeProfile,
  invitationId?: string,
) {
  if (env.DISABLE_GOOGLE_WORKSPACE) {
    if (invitationId) throw new Error("Workspace provisioning is disabled.");
    return profile.companyEmail;
  }
  try {
    const { data } = await getDirectoryClient().users.insert(
      {
        requestBody: {
          name: { givenName: profile.firstName, familyName: profile.lastName },
          primaryEmail: profile.companyEmail,
          recoveryEmail: profile.personalEmail,
          password: generateRandomPassword(),
          changePasswordAtNextLogin: true,
          ...(invitationId && {
            externalIds: [
              {
                type: "custom",
                customType: invitationMarker,
                value: invitationId,
              },
            ],
          }),
        },
      },
      { timeout: 15_000 },
    );
    if (!data.id) throw new Error("Google did not acknowledge the account ID.");
    return data.id;
  } catch (error) {
    if (
      error instanceof Common.GaxiosError &&
      (error.response?.status === 409 ||
        error.message === "Entity already exists.")
    ) {
      throw new WorkspaceAddressTaken();
    }
    // Google errors may carry the request body, including its initial password.
    throw new Error(
      "Workspace account creation was not acknowledged. Resume this invitation to reconcile it.",
    );
  }
}

// Only an account carrying this exact operation's marker can be recovered
// after an ambiguous insert. A matching name or recovery email is insufficient.
export async function findInvitationAccount(
  userKey: string,
  companyEmail: string,
  invitationId: string,
) {
  if (env.DISABLE_GOOGLE_WORKSPACE)
    throw new Error("Workspace provisioning is disabled.");
  try {
    const { data } = await getDirectoryClient().users.get(
      {
        userKey,
        fields: "id,primaryEmail,externalIds,suspended,archived",
      },
      { timeout: 15_000 },
    );
    const ids: unknown = data.externalIds;
    if (
      !data.id ||
      data.suspended ||
      data.archived ||
      data.primaryEmail?.toLowerCase() !== companyEmail ||
      !Array.isArray(ids) ||
      !ids.some(
        (entry) =>
          entry?.type === "custom" &&
          entry.customType === invitationMarker &&
          entry.value === invitationId,
      )
    ) {
      throw new WorkspaceAddressTaken();
    }
    return data.id;
  } catch (error) {
    if (error instanceof Common.GaxiosError && error.response?.status === 404)
      return null;
    throw error;
  }
}

export async function provisionInvitationAccount(
  profile: WelcomeProfile,
  invitationId: string,
) {
  const owned = await findInvitationAccount(
    profile.companyEmail,
    profile.companyEmail,
    invitationId,
  );
  if (owned) return owned;
  try {
    return await createWelcomeAccount(profile, invitationId);
  } catch (error) {
    if (!(error instanceof WorkspaceAddressTaken)) throw error;
    const raced = await findInvitationAccount(
      profile.companyEmail,
      profile.companyEmail,
      invitationId,
    );
    if (!raced) throw error; // A group or alias can also occupy the address.
    return raced;
  }
}

export async function setWelcomePassword(userKey: string) {
  const password = generateRandomPassword();
  if (!env.DISABLE_GOOGLE_WORKSPACE) {
    try {
      await getDirectoryClient().users.update(
        {
          userKey,
          requestBody: { password, changePasswordAtNextLogin: true },
        },
        { timeout: 15_000 },
      );
    } catch {
      throw new Error(
        "Google did not confirm the initial password. No sign-in email has been sent.",
      );
    }
  }
  return password;
}
