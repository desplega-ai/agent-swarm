import { describe, expect, test } from "bun:test";
import type { RbacRole, RbacRolesResponse } from "../api/types";
import { inviteRoleChoice } from "./rbac-roles";

const role = (name: string): RbacRole => ({
  id: name,
  name,
  description: null,
  isBuiltin: true,
  grantsAll: name === "admin",
  primary: name !== "auditor",
  createdAt: "",
  verbs: [],
  sections: [],
  holders: 0,
});

function catalog(effective?: string): RbacRolesResponse {
  const roles = ["admin", "auditor", "requester", "viewer"].map(role);
  const data = { roles, areas: [] } as Partial<RbacRolesResponse>;
  if (effective) data.defaultRole = { configured: effective, effective, source: "config" };
  return data as RbacRolesResponse;
}

const open = { supported: true, pending: false, isError: false };
const older = { supported: false, pending: false, isError: false };
const checkFailed = { supported: false, pending: false, isError: true };
const read = (data: RbacRolesResponse) => ({ isFetchedAfterMount: true, isError: false, data });
const readFailed = { isFetchedAfterMount: true, isError: true, data: catalog("viewer") };

describe("inviteRoleChoice", () => {
  test("opens with the default role, and with Requester when that is Admin or not listed", () => {
    expect(inviteRoleChoice({ gate: open, roles: read(catalog("viewer")) })).toMatchObject({
      preselected: "viewer",
      pick: false,
    });
    for (const effective of ["admin", "gone", "auditor"]) {
      const choice = inviteRoleChoice({ gate: open, roles: read(catalog(effective)) });
      expect(choice.preselected).toBe("requester");
    }
  });

  test("opens with Admin only on an API that a version check confirmed as older", () => {
    expect(inviteRoleChoice({ gate: older, roles: read(catalog()) })).toEqual({
      preselected: "admin",
      pick: false,
      listed: [],
    });
  });

  test("a failed version check takes the default from the role list, else asks", () => {
    expect(
      inviteRoleChoice({ gate: checkFailed, roles: read(catalog("viewer")) }).preselected,
    ).toBe("viewer");
    const asks = { preselected: null, pick: true, listed: [] };
    expect(inviteRoleChoice({ gate: checkFailed, roles: read(catalog()) })).toEqual(asks);
    expect(inviteRoleChoice({ gate: checkFailed, roles: readFailed })).toEqual(asks);
    expect(inviteRoleChoice({ gate: open, roles: readFailed })).toEqual(asks);
  });

  test("waits while the reads run", () => {
    const waits = { preselected: null, pick: false, listed: [] };
    const loading = { isFetchedAfterMount: false, isError: false, data: catalog("viewer") };
    expect(inviteRoleChoice({ gate: open, roles: loading })).toEqual(waits);
    const pending = { supported: false, pending: true, isError: false };
    expect(inviteRoleChoice({ gate: pending, roles: read(catalog("viewer")) })).toEqual(waits);
  });
});
