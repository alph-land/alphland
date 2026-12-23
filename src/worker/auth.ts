/**
 * Better Auth configuration for Cloudflare Worker with D1
 *
 * IMPORTANT: D1 Database Binding Context
 *
 * D1 binding is only available inside the request context in Cloudflare Workers.
 * We cannot create a static auth instance with D1 - it must be created per-request.
 *
 * Authentication Flow with Next.js Proxy:
 * 1. Frontend (localhost:3000) sends auth requests to /api/auth/*
 * 2. Next.js rewrites proxy these to Worker (localhost:8787)
 * 3. For Google OAuth:
 *    - BETTER_AUTH_URL must be the FRONTEND URL (localhost:3000)
 *    - Google redirects to localhost:3000/api/auth/callback/google
 *    - Next.js proxies callback to worker
 *    - Worker sets cookie, which appears on localhost:3000 domain
 */
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { emailOTP } from "better-auth/plugins";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { Resend } from "resend";
import { checkGlobalSignupLimit } from "./rate-limit";

// Import Cloudflare Worker types
type D1Database = any;
type ExecutionContext = {
  waitUntil(promise: Promise<any>): void;
  passThroughOnException(): void;
};

export interface AuthEnv {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  APP_URL?: string;
  RESEND_API_KEY?: string;
  FROM_EMAIL?: string;
  BLOCKED_AUTH_EMAILS?: string;
}

/**
 * Origins allowed to make credentialed requests: better-auth's CSRF check and
 * the Worker's CORS headers both read this, so the two cannot drift apart.
 */
export function getTrustedOrigins(
  env: Pick<AuthEnv, "APP_URL" | "BETTER_AUTH_URL">,
): string[] {
  const publicUrl =
    env.APP_URL || env.BETTER_AUTH_URL || "http://localhost:3000";
  return [publicUrl, "https://alph.land", "https://www.alph.land"];
}

/**
 * Access-Control-Allow-Origin for a credentialed response. Echoes the
 * request's Origin only when it is trusted; reflecting any Origin alongside
 * Allow-Credentials would let any site read a logged-in user's responses.
 */
export function corsOriginFor(
  request: Request,
  env: Pick<AuthEnv, "APP_URL" | "BETTER_AUTH_URL">,
): string {
  const trusted = getTrustedOrigins(env);
  const origin = request.headers.get("Origin");
  return origin && trusted.includes(origin) ? origin : trusted[0];
}

/**
 * Google Cloud service-account addresses (…@<project>.iam.gserviceaccount.com).
 * They are machine identities that can still complete Google OAuth, so they
 * are refused at sign-up.
 */
export function isServiceAccountEmail(
  email: string | null | undefined,
): boolean {
  const domain = (email ?? "").trim().toLowerCase().split("@").pop() ?? "";
  return (
    domain === "iam.gserviceaccount.com" ||
    domain.endsWith(".iam.gserviceaccount.com") ||
    domain === "gserviceaccount.com" ||
    domain.endsWith(".gserviceaccount.com")
  );
}

/**
 * Whether the email is on BLOCKED_AUTH_EMAILS: a comma- or newline-separated
 * list of exact addresses ("someone@example.com") or whole domains
 * ("@example.com"), matched case-insensitively. Unset or empty blocks nobody.
 */
export function isBlockedAuthEmail(
  email: string | null | undefined,
  blockedList: string | null | undefined,
): boolean {
  const address = (email ?? "").trim().toLowerCase();
  if (!address || !blockedList) return false;
  const domain = address.includes("@")
    ? address.slice(address.lastIndexOf("@"))
    : null;
  return blockedList
    .split(/[\s,]+/)
    .map((entry) => entry.trim().toLowerCase())
    .some(
      (entry) =>
        entry !== "" &&
        (entry === address || (entry.startsWith("@") && entry === domain)),
    );
}

/**
 * Whether the user may not get a session: banned, or their email is on
 * BLOCKED_AUTH_EMAILS. A missing is_banned column (migration 022 not applied)
 * means nobody is banned, so only the blocklist applies then.
 */
async function isSignInRefused(
  kysely: Kysely<any>,
  userId: string,
  blockedList: string | undefined,
): Promise<boolean> {
  let row: { email?: string | null; is_banned?: number | null } | undefined;
  try {
    row = await kysely
      .selectFrom("user")
      .select(["email", "is_banned"])
      .where("id", "=", userId)
      .executeTakeFirst();
  } catch (error: any) {
    if (!String(error?.message ?? "").includes("no such column")) throw error;
    row = await kysely
      .selectFrom("user")
      .select("email")
      .where("id", "=", userId)
      .executeTakeFirst();
  }
  return (
    Number(row?.is_banned ?? 0) === 1 ||
    isBlockedAuthEmail(row?.email, blockedList)
  );
}

/**
 * Create auth instance with D1 database
 * Must be called within request context where D1 binding is available
 * @param ctx - ExecutionContext for background tasks (email sending)
 */
export function createAuth(
  db: D1Database,
  env: AuthEnv,
  ctx?: ExecutionContext,
) {
  // Use APP_URL or BETTER_AUTH_URL as the public-facing URL
  const publicUrl = env.APP_URL || env.BETTER_AUTH_URL;

  // Create Kysely instance with D1 dialect
  const kysely = new Kysely<any>({
    dialect: new D1Dialect({ database: db }),
  });

  // Initialize Resend for email sending
  const resend = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;
  const fromEmail = `Alphland <${env.FROM_EMAIL || "onboarding@resend.dev"}>`;

  const logEmail = async (
    to: string,
    subject: string,
    type: string,
    resendId: string | null,
    error: string | null,
  ) => {
    try {
      await db
        .prepare(
          "INSERT INTO email_logs (id, to_email, subject, type, status, resend_id, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch())",
        )
        .bind(
          crypto.randomUUID(),
          to,
          subject,
          type,
          error ? "failed" : "sent",
          resendId,
          error,
        )
        .run();
    } catch (e) {
      console.error("Failed to log email:", e);
    }
  };

  return betterAuth({
    // D1 uses SQLite syntax - must specify type
    database: {
      db: kysely,
      type: "sqlite",
    },

    emailAndPassword: {
      // Off: the site signs in with email codes and Google only. Password
      // sign-in and sign-up were unused by the UI but still reachable.
      enabled: false,
      requireEmailVerification: false, // Must be false for free tier (CPU limit)
      sendResetPassword: ({ user, url }) => {
        // CRITICAL: Returns immediately with resolved promise
        if (!resend || !ctx) {
          console.error("RESEND_API_KEY or ctx not configured");
          return Promise.resolve(); // Return resolved promise immediately
        }

        // Fire and forget: ctx.waitUntil handles background execution
        ctx.waitUntil(
          resend.emails
            .send({
              from: fromEmail,
              to: user.email,
              subject: "Reset your password - Alphland",
              html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                  <h2>Reset Your Password</h2>
                  <p>Hello ${user.name || "there"},</p>
                  <p>We received a request to reset your password for your Alphland account.</p>
                  <p>Click the button below to reset your password:</p>
                  <a href="${url}" style="display: inline-block; padding: 12px 24px; background-color: #007bff; color: white; text-decoration: none; border-radius: 4px; margin: 16px 0;">Reset Password</a>
                  <p>Or copy and paste this link into your browser:</p>
                  <p style="color: #666; word-break: break-all;">${url}</p>
                  <p>If you didn't request this password reset, you can safely ignore this email.</p>
                  <p>This link will expire in 1 hour.</p>
                  <hr style="border: none; border-top: 1px solid #ddd; margin: 24px 0;">
                  <p style="color: #666; font-size: 12px;">This email was sent by Alphland</p>
                </div>
              `,
            })
            .then(({ data, error: sendError }) => {
              if (sendError) {
                console.error(
                  "Failed to send password reset email:",
                  sendError,
                );
                return logEmail(
                  user.email,
                  "Reset your password - Alphland",
                  "password_reset",
                  null,
                  String((sendError as any).message || sendError),
                );
              } else {
                console.log(`Password reset email sent to ${user.email}`);
                return logEmail(
                  user.email,
                  "Reset your password - Alphland",
                  "password_reset",
                  (data as any)?.id || null,
                  null,
                );
              }
            })
            .catch((err) => {
              console.error("Password reset email error:", err);
            }),
        );

        // Return resolved promise immediately - Better Auth continues without waiting
        return Promise.resolve();
      },
    },

    emailVerification: {
      sendOnSignUp: true, // Enable automatic email sending on signup
      sendVerificationEmail: ({ user, url }) => {
        // CRITICAL: Returns immediately with resolved promise
        // No await anywhere in this function

        if (!resend || !ctx) {
          console.error("RESEND_API_KEY or ctx not configured");
          return Promise.resolve(); // Return resolved promise immediately
        }

        // Fire and forget: ctx.waitUntil handles the Promise in background
        // Better Auth won't wait because we return immediately
        ctx.waitUntil(
          resend.emails
            .send({
              from: fromEmail,
              to: user.email,
              subject: "Verify your email - Alphland",
              html: `
                <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                  <h2>Welcome to Alphland!</h2>
                  <p>Hello ${user.name || "there"},</p>
                  <p>Thank you for signing up! Please verify your email address to complete your registration.</p>
                  <p>Click the button below to verify your email:</p>
                  <a href="${url}" style="display: inline-block; padding: 12px 24px; background-color: #007bff; color: white; text-decoration: none; border-radius: 4px; margin: 16px 0;">Verify Email</a>
                  <p>Or copy and paste this link into your browser:</p>
                  <p style="color: #666; word-break: break-all;">${url}</p>
                  <p>If you didn't create an account with Alphland, you can safely ignore this email.</p>
                  <hr style="border: none; border-top: 1px solid #ddd; margin: 24px 0;">
                  <p style="color: #666; font-size: 12px;">This email was sent by Alphland</p>
                </div>
              `,
            })
            .then(({ data, error: sendError }) => {
              if (sendError) {
                console.error("Failed to send verification email:", sendError);
                return logEmail(
                  user.email,
                  "Verify your email - Alphland",
                  "email_verification",
                  null,
                  String((sendError as any).message || sendError),
                );
              } else {
                console.log(`Verification email sent to ${user.email}`);
                return logEmail(
                  user.email,
                  "Verify your email - Alphland",
                  "email_verification",
                  (data as any)?.id || null,
                  null,
                );
              }
            })
            .catch((err) => {
              console.error("Email sending error:", err);
            }),
        );

        // Return resolved promise immediately - Better Auth continues without waiting
        return Promise.resolve();
      },
    },

    socialProviders: {
      google: {
        clientId: env.GOOGLE_CLIENT_ID!,
        clientSecret: env.GOOGLE_CLIENT_SECRET!,
        enabled: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET),
      },
    },

    plugins: [
      emailOTP({
        otpLength: 6,
        expiresIn: 300, // 5 minutes
        // Explicit rather than relying on the default. better-auth's own
        // counter is read-then-write and can be raced; the atomic per-email
        // limit in rate-limit.ts is what actually stops parallel guessing.
        allowedAttempts: 3,
        sendVerificationOTP: async ({
          email,
          otp,
        }: {
          email: string;
          otp: string;
          type: string;
        }) => {
          if (!resend || !ctx) {
            console.error("RESEND_API_KEY or ctx not configured");
            return;
          }

          ctx.waitUntil(
            resend.emails
              .send({
                from: fromEmail,
                to: email,
                subject: "Your login code - Alphland",
                html: `
                  <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
                    <h2>Your Login Code</h2>
                    <p>Use the code below to sign in to Alphland. It expires in 5 minutes.</p>
                    <div style="font-size: 36px; font-weight: bold; letter-spacing: 8px; text-align: center; padding: 24px; background: #f5f5f5; border-radius: 8px; margin: 24px 0;">
                      ${otp}
                    </div>
                    <p>If you didn't request this code, you can safely ignore this email.</p>
                    <hr style="border: none; border-top: 1px solid #ddd; margin: 24px 0;">
                    <p style="color: #666; font-size: 12px;">This email was sent by Alphland</p>
                  </div>
                `,
              })
              .then(({ data, error: sendError }) => {
                if (sendError) {
                  console.error("Failed to send OTP email:", sendError);
                  return logEmail(
                    email,
                    "Your login code - Alphland",
                    "otp",
                    null,
                    String((sendError as any).message || sendError),
                  );
                } else {
                  console.log(`OTP email sent to ${email}`);
                  return logEmail(
                    email,
                    "Your login code - Alphland",
                    "otp",
                    (data as any)?.id || null,
                    null,
                  );
                }
              })
              .catch((err) => {
                console.error("OTP email error:", err);
              }),
          );
        },
      }),
    ],

    session: {
      expiresIn: 60 * 60 * 24 * 7, // 7 days
      updateAge: 60 * 60 * 24,
      cookieCache: {
        enabled: false, // Disabled: session data exceeds cookie size limit
      },
    },

    baseURL: publicUrl,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: getTrustedOrigins(env),

    // TODO: Re-enable account settings when we have a real production domain
    // Currently commented out to avoid cookie/state issues in preview domains
    // account: {
    //   accountLinking: {
    //     enabled: true,
    //   },
    //   skipStateCookieCheck: true, // Skip state cookie check for Vercel preview domains
    // },

    advanced: {
      database: {
        generateId: () => crypto.randomUUID(),
      },
    },

    // Database hooks: block service accounts, blocklisted emails and banned
    // users, and auto-generate a default username on user creation
    databaseHooks: {
      session: {
        create: {
          // A banned or blocklisted user must not get a new session,
          // whatever the sign-in method.
          before: async (session) => {
            if (
              await isSignInRefused(
                kysely,
                session.userId,
                env.BLOCKED_AUTH_EMAILS,
              )
            ) {
              throw new APIError("FORBIDDEN", {
                message: "This account has been suspended.",
              });
            }
          },
        },
      },
      user: {
        create: {
          // Google service accounts are machine identities, not people;
          // blocklisted emails may not create an account either.
          before: async (user) => {
            if (isServiceAccountEmail(user.email)) {
              throw new APIError("FORBIDDEN", {
                message: "Service accounts cannot sign up.",
              });
            }
            if (isBlockedAuthEmail(user.email, env.BLOCKED_AUTH_EMAILS)) {
              throw new APIError("FORBIDDEN", {
                message: "This email cannot be used to sign up.",
              });
            }
            // Site-wide cap last, so refused emails do not use it up.
            const limited = await checkGlobalSignupLimit({ DB: db });
            if (limited) {
              throw new APIError(
                limited.status === 429
                  ? "TOO_MANY_REQUESTS"
                  : "SERVICE_UNAVAILABLE",
                { message: limited.error },
              );
            }
          },
          after: async (user) => {
            const maxRetries = 3;
            for (let attempt = 0; attempt < maxRetries; attempt++) {
              try {
                // Generate default username from email
                const emailPrefix = user.email
                  .split("@")[0]
                  .replace(/[^a-zA-Z0-9]/g, "")
                  .toLowerCase()
                  .slice(0, 20);

                // Generate random alphanumeric suffix (4 chars + extra on retry)
                const suffixLength = 4 + attempt;
                const randomSuffix = Array.from(
                  crypto.getRandomValues(new Uint8Array(suffixLength)),
                )
                  .map((b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36])
                  .join("");

                const defaultUsername = `${emailPrefix}_${randomSuffix}`;
                const now = Math.floor(Date.now() / 1000);

                // Ensure user_profiles row exists (fallback if trigger didn't run)
                await kysely
                  .insertInto("user_profiles")
                  .values({
                    id: crypto.randomUUID(),
                    user_id: user.id,
                    username: defaultUsername,
                    is_default_username: 1,
                    created_at: now,
                    updated_at: now,
                  })
                  .onConflict((oc) =>
                    oc.column("user_id").doUpdateSet({
                      username: defaultUsername,
                      is_default_username: 1,
                      updated_at: now,
                    }),
                  )
                  .execute();

                console.log(
                  `[AUTH] Auto-generated username "${defaultUsername}" for user ${user.id}`,
                );
                return; // Success, exit loop
              } catch (error: any) {
                // If it's a UNIQUE constraint violation on username, retry with longer suffix
                if (
                  attempt < maxRetries - 1 &&
                  error?.message?.includes("UNIQUE")
                ) {
                  console.warn(
                    `[AUTH] Username collision on attempt ${attempt + 1}, retrying...`,
                  );
                  continue;
                }
                // Don't fail user creation if username generation fails
                console.error(
                  "[AUTH] Failed to generate default username:",
                  error,
                );
              }
            }
          },
        },
      },
    },
  });
}
