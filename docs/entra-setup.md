# Entra ID setup for Meeting Notetaker

Meeting Notetaker signs people in with Microsoft Entra ID and decides what each person may see from
the **app roles** in their sign-in token, the same convention as our other internal apps: roles are
defined on the app registration, assigned under Enterprise applications to security groups, and
read from the token's `roles` claim. This page is the whole setup, in order. Sign-in itself (the
redirect URI, the client secret, HTTPS) is described in `web/README.md`, "Sign-in"; this page
assumes the app registration from there exists and sign-in works. The **Admin → Setup** panel in
the app runs the same checks live (DNS name, certificate, sign-in keys, the Graph permissions the
tenant actually granted, roles and admins, calendar, mail) and shows the values to copy; its
"App roles and admins" step condenses this page.

## What the roles mean

| Display name | Value | Description |
|---|---|---|
| Notetaker User | `Notetaker.User` | Send the bot to meetings and see the meetings they own (sent themselves, or organised when the calendar sent the bot), plus meetings they are a viewer of (they asked for a bot where one was already running). |
| Notetaker Manager | `Notetaker.Manager` | Everything a User can do, plus the meetings owned by the people they manage (see "Reporting lines"). |
| Notetaker Admin | `Notetaker.Admin` | Everything: every meeting including those nobody owns, changing a meeting's owner, the Admin page (roles, reporting lines, Entra sync). |

- Admin implies Manager and User; Manager implies User.
- Values are compared case-insensitively (`notetaker.admin` works), because they are typed by hand
  in the portal. Anything else in the claim is ignored.
- The token's roles, the local overrides an admin sets on the Admin page and `ADMIN_EMAILS` are
  unioned: an override can add Manager or Admin, it cannot take away a role Entra gave.
- Roles are read at sign-in and kept in the session (12 hours). A role assigned or removed in
  Entra takes effect at the person's next sign-in; an override on the Admin page takes effect at
  once.

## 1. Define the app roles

1. Entra admin center, **App registrations**, `Meeting Notetaker`, **App roles**, **Create app role**.
2. Create the three roles from the table above, each with:
   - Display name and Value exactly as in the table,
   - Allowed member types: **Users/Groups**,
   - Description: the text from the table,
   - **Do you want to enable this app role?** ticked.

No token configuration is needed: Entra puts assigned app roles into the ID token's `roles` claim
by itself.

## 2. Assign the roles, preferably to groups

1. **Enterprise applications**, `Meeting Notetaker`, **Users and groups**, **Add user/group**.
2. Pick a security group (for example `SG-Notetaker-Users`) and the role `Notetaker User`. Repeat
   for managers (`SG-Notetaker-Managers`, `Notetaker Manager`) and admins (`SG-Notetaker-Admins`,
   `Notetaker Admin`). Assigning to groups needs Entra ID P1 or higher; on a lower tier assign
   people one by one.
3. Optional, to keep people with no role out entirely: **Properties**, **Assignment required?**
   = Yes. Entra then refuses the sign-in itself (see "What failures look like").

Nested groups are not expanded for app role assignment: put people directly in the assigned group.

## 3. Fallbacks while roles are not assigned yet (`web/server/.env`)

| Variable | Default | Meaning |
|---|---|---|
| `AUTH_DEFAULT_ROLE` | `user` | `user`: anyone who gets through sign-in (tenant, `AUTH_ALLOWED_DOMAIN`, `AUTH_ALLOWED_GROUP`) is a User even without a `roles` claim. `none`: a role is required; set this once the groups are assigned. |
| `ADMIN_EMAILS` | empty | Comma-separated addresses that are always Admin. Bootstraps the first admin without a tenant change; keep it short. |
| `MANAGER_SCOPE` | `tree` | `tree`: a manager sees their reports' meetings and their reports' reports', down the whole line. `direct`: direct reports only. |
| `USERS_SYNC_FROM_ENTRA` | `false` | `true`: read the whole org chart from Entra every hour (needs step 4). |
| `MANAGER_FROM_ORG_CHART` | `true` | `true`: anyone who manages at least one active person (a reporting line from Entra or the Admin page) is a Manager, without the `Notetaker.Manager` role. `false`: a reporting line grants nothing by itself; the manager also needs the role or an override. |

## 4. Org chart from Entra (optional, recommended)

Who a manager manages comes from the reporting lines the app stores. An admin can edit them on the
Admin page; or the app reads the whole tenant's org chart from Entra (the **Manager** field on each
user's profile). With the default `MANAGER_FROM_ORG_CHART=true` that org chart alone decides who is
a manager and whose transcripts they see.

1. **App registrations**, `Meeting Notetaker`, **API permissions**, **Add a permission**,
   **Microsoft Graph**, **Application permissions**, `User.Read.All`, **Add permissions**.
2. **Grant admin consent for your organisation**. The status column must show a green tick.
3. Set `USERS_SYNC_FROM_ENTRA=true` in `web/server/.env` and restart the server (`notetaker restart server`
   on the Mac). The sync also needs `AUTH_TENANT_ID`, `AUTH_CLIENT_ID` and `AUTH_CLIENT_SECRET`;
   sign-in itself may still be off.

Every hour (and on **Sync now** on the Admin page) the server reads the directory once, as the
app, one page per 999 people:

```
GET /v1.0/users?$filter=userType eq 'Member' and accountEnabled eq true
    &$select=id,displayName,mail,userPrincipalName,jobTitle,department,userType,accountEnabled
    &$expand=manager($select=id,mail,userPrincipalName,displayName)&$top=999
```

following `@odata.nextLink`. If the tenant rejects that filter (400), it retries once with
`ConsistencyLevel: eventual` and `$count=true`, and then without `$filter`, picking members with an
enabled account itself; the form that worked is tried first next time.

- It keeps people whose mail (or, failing that, UPN) is in `AUTH_ALLOWED_DOMAIN` (default
  `example.com`), stores each one (name, job title, department) and each manager → report pair as a
  reporting line marked "Entra".
- People in the domain whom the directory no longer returns (removed, disabled, turned into a
  guest) are marked **inactive**, never deleted: they lose their Entra lines and every role (an
  address in `ADMIN_EMAILS` excepted), and nobody becomes a manager through them. Lines an admin
  saved for them stay. They become active again if Entra returns them. People an admin added by
  hand are never deactivated. Guard: if more than `USERS_SYNC_DEACTIVATE_MAX_PCT` (default 20)
  percent of the active people, and at least 3, would be deactivated at once, that sync deactivates
  nobody and keeps their lines, logs a warning, and the Admin page and Setup panel show
  "deactivation skipped: N people missing, guard".
- Lines an admin saved always win: once an admin saves a manager's list on the Admin page, the sync
  leaves that manager alone (clear the list to hand it back).
- A failed read (403, 5xx) or a directory with nobody in the domain changes nothing. The server
  logs one line per sync (people, lines, changed) and a warning with the Graph status on failure.

**Who is a manager.** With `MANAGER_FROM_ORG_CHART=true` (default), anyone who manages at least
one active person holds the Manager role, in addition to the `Notetaker.Manager` app role, a
Manager or Admin override and `ADMIN_EMAILS`. Assigning `Notetaker.Manager` in Entra is then only
needed for someone with no reports in the org chart. The Admin page shows why each person is a
manager ("via org chart", "app role", "override", "ADMIN_EMAILS"), and its **Org chart** section
(collapsed) shows the stored tree so you can check what Entra returned. Set
`MANAGER_FROM_ORG_CHART=false` to require the role as before. Visibility follows `MANAGER_SCOPE`
(default `tree`: everything owned by the manager's whole subtree).

The same app registration already has the application permissions other features use
(`Calendars.Read` for calendar-driven joins, `Mail.Send` for the end-of-call mail). Sign-in needs
no Graph permission: the roles come in the ID token.

## 5. Check it

1. Sign in, then open `/api/me` in the same browser. It shows `roles` (what the app uses),
   `token_roles` (what Entra sent), `is_admin`, `is_manager` and `manages`.
2. The nav shows your name and your highest role as a chip; admins get an **Admin** tab.
3. On the Admin page, the "Roles from Entra" column shows each person's roles at their last sign-in.
4. Admin → Setup: the "App roles and admins" step should read "An admin exists", and with the
   sync on, the org chart line shows the last sync, people, lines and managers (or the guard
   message). "Graph permissions" lists `User.Read.All` as granted once step 4 is done.

## What failures look like

| Symptom | Cause | Fix |
|---|---|---|
| "Your account has no Meeting Notetaker role" screen after sign-in; `/api/me` shows `"roles": []`, and every other API call answers 403 | `AUTH_DEFAULT_ROLE=none` and nothing assigned to the person | Assign a role (step 2), then sign out and in again |
| Entra error AADSTS50105 ("not assigned to a role for the application") before reaching the app | **Assignment required** is on and the person is not in an assigned group | Add them to an assigned group |
| `/api/me` shows `token_roles: []` although the group is assigned | The person signed in before the assignment, or is only in a nested group | Sign out and in again; put them directly in the assigned group |
| `token_roles` shows the role but `roles` does not | The Value in the portal differs from the table (for example a typo or a space) | Fix the role's Value; casing does not matter |
| A manager sees only their own meetings | No reporting lines, or (with `MANAGER_FROM_ORG_CHART=false`) no Manager role | Check the person's row on the Admin page: "Manager role" and "Team (n)"; the Org chart section shows what Entra returned |
| Someone who left still shows up | Marked inactive by the sync (amber "inactive" chip): no role, no visibility | Nothing to do; their admin lines stay until an admin edits them |
| Everyone with a report became a manager | `MANAGER_FROM_ORG_CHART=true` (default) | Intended; set it to `false` to require the `Notetaker.Manager` role |
| Admin page: "Org chart: … failed: Graph 403" | `User.Read.All` missing or not consented | Step 4.1 and 4.2; the Setup panel's roles step says "needed" |
| Admin page: "Org chart sync off" | `USERS_SYNC_FROM_ENTRA` not `true`, or the client secret is not set | Step 4.3; the sync needs `AUTH_TENANT_ID`, `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET` |
| A meeting exists but someone gets "not found" | It is not theirs, not their reports', or nobody owns it (admins only) | An admin assigns the owner from the meeting header or the Admin page |

With sign-in off (`AUTH_CLIENT_ID` empty) none of this applies: the app is single-user, everything
is visible, and `/api/me` describes a synthetic admin.
