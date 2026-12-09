// Groups: a B2B SaaS where users work in workspaces that belong to companies.
// The use cases of the groups guide, one function each, all on the shared client.
import type { CallResult, Shahin } from '@aasaam/shahin-sdk-node';

/** A workspace row, as your database returns it. */
export interface Workspace {
  id: string;
  companyId: string;
  name: string;
  plan: 'free' | 'pro' | 'team';
  seats: number;
}

// #region created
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
// #endregion

// #region plan
/** The workspace upgrades and buys seats: set the plan, add the seats, record who did it. */
export function planChanged(shahin: Shahin, ws: Workspace, from: string, addedSeats: number, byUserId: string): CallResult {
  shahin.groupIdentify('workspace', ws.id, { plan: ws.plan }, { ops: { add: { seats: addedSeats } } });
  return shahin.track('plan_changed', { from, to: ws.plan, added_seats: addedSeats }, {
    userId: byUserId,
    groups: { workspace: ws.id, company: ws.companyId },
  });
}
// #endregion

// #region members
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
// #endregion

// #region context
/** Every product event inside a workspace carries it, so it can be counted per workspace and per company. */
export function reportViewed(shahin: Shahin, ws: Workspace, userId: string, report: string): CallResult {
  return shahin.track('report_viewed', { report }, {
    userId,
    groups: { workspace: ws.id, company: ws.companyId },
  });
}
// #endregion

// #region deleted
/** The workspace is deleted: hide its profile from now on. Past events stay. */
export function workspaceDeleted(shahin: Shahin, ws: Workspace, byUserId: string, memberIds: readonly string[]): void {
  shahin.track('workspace_deleted', null, { userId: byUserId, groups: { workspace: ws.id, company: ws.companyId } });
  for (const id of memberIds) shahin.groupUnlink(id, 'workspace', ws.id);
  shahin.deleteGroupProfile('workspace', ws.id);
}
// #endregion
