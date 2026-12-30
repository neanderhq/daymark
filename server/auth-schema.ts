import { relations, sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, boolean, index, uniqueIndex } from "drizzle-orm/pg-core";

export type Role = "admin" | "member";

/** One company with its people. Every person belongs to one workspace. */
export const workspace = pgTable("workspace", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  logo: text("logo"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at")
    .defaultNow()
    .$onUpdate(() => /* @__PURE__ */ new Date())
    .notNull(),
  timezone: text("timezone").default("UTC").notNull(),
  username: text("username").unique(),
  bookingEmails: boolean("booking_emails").default(true).notNull(),
  /** Empty only for an account that an older version of the app opened. It gets its own workspace at the next sign-in. */
  workspaceId: text("workspace_id").references(() => workspace.id),
  role: text("role").$type<Role>().default("member").notNull(),
  /** Somebody who left. They can't sign in, and an admin gave their work to a colleague. */
  deactivatedAt: timestamp("deactivated_at"),
  /** They joined with a copied link, so nobody proved the address yet. The app doesn't write to it. */
  emailUnconfirmed: boolean("email_unconfirmed").default(false).notNull(),
  teamEmails: boolean("team_emails").default(true).notNull(),
  reminderEmails: boolean("reminder_emails").default(true).notNull(),
  // The name and the logo live in the workspace now. Versions before it still read these two columns.
  oldWorkspaceName: text("workspace_name").default("My workspace").notNull(),
  oldWorkspaceLogo: text("workspace_logo"),
}, (table) => [
  index("user_workspaceId_idx").on(table.workspaceId),
  check("user_role_check", sql`${table.role} in ('admin', 'member')`),
]);

/** The link is made from the id and the app's secret, so nothing in this table opens it. */
export const invitation = pgTable("invitation", {
  id: text("id").primaryKey(),
  workspaceId: text("workspace_id").notNull().references(() => workspace.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role").$type<Role>().notNull(),
  invitedBy: text("invited_by").references(() => user.id, { onDelete: "set null" }),
  expiresAt: timestamp("expires_at").notNull(),
  /** When the last email went out. Empty means that somebody has to pass the link on. */
  sentAt: timestamp("sent_at"),
  acceptedAt: timestamp("accepted_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("invitation_open_email_unique").on(table.workspaceId, table.email).where(sql`${table.acceptedAt} is null`),
  check("invitation_role_check", sql`${table.role} in ('admin', 'member')`),
  check("invitation_email_lowercase_check", sql`${table.email} = lower(${table.email})`),
]);

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (table) => [index("session_userId_idx").on(table.userId)],
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("account_userId_idx").on(table.userId)],
);

export const verification = pgTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at")
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("verification_identifier_idx").on(table.identifier)],
);

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));
