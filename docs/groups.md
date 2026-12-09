# Groups

```ts
shahin.groupIdentify(type: string, id: string, traits?: object | null, options?: ProfileOptions): CallResult
shahin.groupLink(userId: string, type: string, id: string, options?: Omit<Envelope, 'userId'>): CallResult
shahin.groupUnlink(userId: string, type: string, id: string, options?: Omit<Envelope, 'userId'>): CallResult
shahin.deleteGroupProfile(type: string, id: string, options?: Omit<Envelope, 'userId'>): CallResult
// and on every event: shahin.track(name, props, { groups: { [type]: id } })
```

## When to use

Use groups when your customers are **accounts, not only people**: a B2B product where users work
inside a company, a workspace or a team. Groups let you answer account questions next to user
questions: how many workspaces used reports this week, which companies on the Pro plan exported
nothing, how active the members of one account are.

Three pieces work together, and each has its own call:

| Piece | Call | Example |
|---|---|---|
| The group's **profile**: what is true about the account now | `groupIdentify` | workspace `ws-7` is on Pro with 12 seats |
| **Membership**: which users belong to it | `groupLink`, `groupUnlink` | user `u-42` joined workspace `ws-7` |
| **Context** on events: which account an event happened in | `track` with `options.groups` | `report_viewed` in workspace `ws-7`, company `acme` |

If your product has no accounts, you do not need groups: [profiles](profiles.md) and
[events](tracking.md) are enough.

## Concepts

### Group types and ids

A group is named by a **type** and an **id**. The type is the kind of account (`company`,
`workspace`, `team`, `project`); the id is your own id for one of them (`acme`, `ws-7`). A group
profile belongs to the pair: `workspace`/`7` and `team`/`7` are two groups.

- **Type**: trimmed and lower-cased, then 1 to 31 characters of `a-z`, `0-9` and `_`
  (`^[a-z0-9_]{1,31}$`). `Company` is sent as `company`; `sales team` and `work-space` are refused.
- **Id**: a non-blank string, trimmed, at most 256 UTF-8 bytes. Pass numbers as strings: `String(row.id)`.
- A bad type or id drops the call [`invalid_groups`].

Choose a few types and keep them fixed: a type is how reports tell accounts of one kind apart. Use
your database keys as ids, not names that change (`acme`, not `ACME Inc.`); put the name in a trait.

### Group profiles: `groupIdentify`

`groupIdentify(type, id, traits, { ops })` sets the group's traits, exactly as
[`identify`](profiles.md) does for a user: `traits` means set, and the same six trait operators
(`setOnce`, `add`, `append`, `union`, `remove`, `unset`) apply, with the same rules and limits
([traits](profiles.md#traits), [trait operators](profiles.md#trait-operators)). `traits` must be a
plain object [`invalid_traits`].

A `userId` in the options is sent with the request (`u`). It does not make that user a member and
does not change their profile. Use `groupLink` for membership.

### Membership: `groupLink` and `groupUnlink`

`groupLink(userId, type, id)` makes the user a member of the group from now on; `groupUnlink` ends
the membership. One call is one membership of one user in one group; a user may belong to many
groups, of one type or several. Both calls are sent in call order with the other calls about the same
user and group, so a link followed by an unlink arrives in that order (see
[order](delivery.md#order)). Membership needs no `groupIdentify` first.

### Groups on events

`track` takes `groups` next to the envelope: up to 5 groups, type to id, such as
`{ workspace: 'ws-7', company: 'acme' }` [`invalid_groups`]. The event is then about those groups as
well as about its user, which is what lets events be counted per account.

Membership and event context are separate. `groupLink` records that a user belongs to a group; it
does **not** add the group to the user's later events. Every event that happens inside an account
passes that account in `groups`, every time. A user in two workspaces passes the one the event
happened in.

Consecutive `track` calls with equal `groups` (and an equal envelope) share one request; a different
`groups` starts a new one.

### Deleting a group: `deleteGroupProfile`

`deleteGroupProfile(type, id)` hides the group's profile from now on. Nothing is erased: past events
that carried the group stay and still count, and users keep their own profiles. A later
`groupIdentify` for the same type and id starts a new profile from nothing. `deleteGroupProfile`
sends no unlinks: if the memberships should end, unlink each member.

### Order and retries

Each group call is a request of its own (`group_identify_api`, `group_link`, `group_unlink`,
`group_delete`), carrying its own id and the moment of the call, and Shahin orders group changes by
that moment, as for user profiles (see [profiles](profiles.md#the-profile-and-what-identify-sends)).
A retried request is applied once; a repeated `add` call counts again (see
[retries](profiles.md#retries)).

## Use cases: a B2B SaaS, end to end

A team-workspace product: users sign up, create workspaces that belong to their company, invite
colleagues, upgrade, use reports, and sometimes delete a workspace. Each snippet is a function from
the [groups example](../examples/groups.ts), which this repository's tests run.

### A workspace is created

Describe the group, make the creator its first member, and record the event with its context:

<!-- example: groups#created -->
```ts
/** A user creates a workspace: describe the group, make the creator a member, record the event. */
export function workspaceCreated(shahin: Shahin, ws: Workspace, creatorId: string): void {
  shahin.groupIdentify('workspace', ws.id, { name: ws.name, plan: ws.plan, seats: ws.seats, members: 1 }, {
    ops: { setOnce: { created_by: creatorId, first_plan: ws.plan } },
  });
  shahin.groupLink(creatorId, 'workspace', ws.id);
  shahin.track('workspace_created', { plan: ws.plan }, {
    userId: creatorId,
    groups: { workspace: ws.id, company: ws.companyId },
  });
}
```

The company is a group too, named on the event. Describe it with its own
`groupIdentify('company', …)` when your system knows its traits (industry, size, country).

### The plan changes and seats are added

<!-- example: groups#plan -->
```ts
/** The workspace upgrades and buys seats: set the plan, add the seats, record who did it. */
export function planChanged(shahin: Shahin, ws: Workspace, from: string, addedSeats: number, byUserId: string): CallResult {
  shahin.groupIdentify('workspace', ws.id, { plan: ws.plan }, { ops: { add: { seats: addedSeats } } });
  return shahin.track('plan_changed', { from, to: ws.plan, added_seats: addedSeats }, {
    userId: byUserId,
    groups: { workspace: ws.id, company: ws.companyId },
  });
}
```

| | `plan` | `seats` | `first_plan` |
|---|---|---|---|
| After `workspaceCreated` (Free, 3 seats) | `free` | `3` | `free` |
| After `planChanged` to Pro, adding 9 seats | `pro` | `12` | `free` |

The trait says where the workspace is now; the `plan_changed` event says when it moved, and who moved
it.

### Members join and leave

<!-- example: groups#members -->
```ts
/** A user accepts an invitation. */
export function memberJoined(shahin: Shahin, ws: Workspace, userId: string, role: 'admin' | 'member'): void {
  shahin.groupLink(userId, 'workspace', ws.id);
  shahin.groupIdentify('workspace', ws.id, null, { ops: { add: { members: 1 } } });
  shahin.track('member_joined', { role }, { userId, groups: { workspace: ws.id, company: ws.companyId } });
}

/** A user leaves, or is removed. Their past events keep the workspace they were sent with. */
export function memberLeft(shahin: Shahin, ws: Workspace, userId: string): void {
  shahin.track('member_left', null, { userId, groups: { workspace: ws.id, company: ws.companyId } });
  shahin.groupUnlink(userId, 'workspace', ws.id);
  shahin.groupIdentify('workspace', ws.id, null, { ops: { add: { members: -1 } } });
}
```

`add` keeps a running member count on the group without reading it first. The role is a prop of
the event; if a user's role in the workspace matters later, keep it as a trait of the user.

### Every product event carries the account

<!-- example: groups#context -->
```ts
/** Every product event inside a workspace carries it, so it can be counted per workspace and per company. */
export function reportViewed(shahin: Shahin, ws: Workspace, userId: string, report: string): CallResult {
  return shahin.track('report_viewed', { report }, {
    userId,
    groups: { workspace: ws.id, company: ws.companyId },
  });
}
```

Build the `groups` object in one place, next to your envelope helper (see
[identity](identity.md#the-envelope)), so no event inside a workspace forgets it.

### The workspace is deleted

<!-- example: groups#deleted -->
```ts
/** The workspace is deleted: hide its profile from now on. Past events stay. */
export function workspaceDeleted(shahin: Shahin, ws: Workspace, byUserId: string, memberIds: readonly string[]): void {
  shahin.track('workspace_deleted', null, { userId: byUserId, groups: { workspace: ws.id, company: ws.companyId } });
  for (const id of memberIds) shahin.groupUnlink(id, 'workspace', ws.id);
  shahin.deleteGroupProfile('workspace', ws.id);
}
```

## Reference

| Call or option | Rule | Dropped with |
|---|---|---|
| `type` | trimmed, lower-cased, then `^[a-z0-9_]{1,31}$` | `invalid_groups` |
| `id` | non-blank string, trimmed, at most 256 UTF-8 bytes | `invalid_groups` |
| `groupIdentify` `traits`, `options.ops` | as for [`identify`](profiles.md#reference) | `invalid_traits`, `invalid_ops` |
| `groupIdentify` `options.userId` | sent with the request; non-blank, at most 256 UTF-8 bytes | `invalid_user_id` |
| `groupLink`, `groupUnlink` `userId` | non-blank, at most 256 UTF-8 bytes | `invalid_user_id` |
| `track` `options.groups` | at most 5 entries, type to id, rules above; two types equal after lower-casing refused | `invalid_groups` |
| `deleteGroupProfile` | type and id as above; no traits, no ops | `invalid_groups` |
| Envelope options (`deviceId`, `clientIp`, `clientUserAgent`) | strings, sent with the request | `invalid_envelope` |

## Common mistakes

- **Expecting membership to tag events.** `groupLink` does not add `groups` to later `track` calls.
  Pass `groups` on each event.
- **Names as ids.** `groupIdentify('company', 'ACME Inc.')` makes the display name the key; a rename
  makes a new group. Use your database id and put the name in a trait.
- **Numbers as ids.** `groupLink(userId, 'workspace', 7)` is refused by the types and drops the call
  at run time [`invalid_groups`]. Pass `'7'`.
- **Too many types on one event.** Six groups on one event drops it. Name the account levels a
  report needs (usually one or two).
- **A `userId` in `groupIdentify` for membership.** It is sent with the request, but it does not link
  the user to the group. Use `groupLink`.
- **Treating `deleteGroupProfile` as erasure.** It hides the group's profile; past events stay.
