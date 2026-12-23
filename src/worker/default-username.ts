/**
 * Default usernames ({email_prefix}_{random}) for profiles that have none.
 *
 * The auth user-create hook normally sets one at sign-up, but that hook can
 * fail silently or predate the account, leaving user_profiles.username NULL.
 * The header and /bounty/profile both need a username, so /api/users/me
 * fills it in on read.
 */

type D1Database = any;

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

export function makeDefaultUsername(
  email: string | null | undefined,
  suffixLength = 4,
): string {
  const prefix =
    (email ?? "")
      .split("@")[0]
      .replace(/[^a-zA-Z0-9]/g, "")
      .toLowerCase()
      .slice(0, 20) || "user";
  const suffix = Array.from(
    crypto.getRandomValues(new Uint8Array(suffixLength)),
  )
    .map((b) => ALPHABET[b % 36])
    .join("");
  return `${prefix}_${suffix}`;
}

/**
 * Give the user's profile a default username if it has none.
 * Returns the username it set, or null if it set nothing.
 */
export async function ensureDefaultUsername(
  db: D1Database,
  userId: string,
  email: string | null | undefined,
): Promise<string | null> {
  const now = Math.floor(Date.now() / 1000);
  for (let attempt = 0; attempt < 3; attempt++) {
    const username = makeDefaultUsername(email, 4 + attempt);
    try {
      let result;
      try {
        result = await db
          .prepare(
            `UPDATE user_profiles
             SET username = ?, is_default_username = 1, updated_at = ?
             WHERE user_id = ? AND (username IS NULL OR username = '')`,
          )
          .bind(username, now, userId)
          .run();
      } catch (error: any) {
        // is_default_username missing (older schema): set the username alone.
        if (!String(error?.message ?? "").includes("no such column")) {
          throw error;
        }
        result = await db
          .prepare(
            `UPDATE user_profiles SET username = ?, updated_at = ?
             WHERE user_id = ? AND (username IS NULL OR username = '')`,
          )
          .bind(username, now, userId)
          .run();
      }
      return (result?.meta?.changes ?? 0) > 0 ? username : null;
    } catch (error: any) {
      if (String(error?.message ?? "").includes("UNIQUE") && attempt < 2) {
        continue;
      }
      console.error("[default-username] Failed to set username:", error);
      return null;
    }
  }
  return null;
}
