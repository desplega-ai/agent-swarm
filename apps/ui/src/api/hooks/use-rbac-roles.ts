import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RbacRole, RbacRoleCreateInput, RbacRoleInput, RbacRolesResponse } from "@/api/types";
import { applyRoleChange, type RoleChange } from "@/lib/rbac-roles";
import { api } from "../client";

const ROLES_KEY = ["rbac-roles"];

/** `GET /api/rbac/roles`: every role, plus the area catalog of the role editor. */
export function useRbacRoles(opts?: { enabled?: boolean }) {
  return useQuery({
    queryKey: ROLES_KEY,
    queryFn: () => api.fetchRbacRoles(),
    enabled: opts?.enabled ?? true,
    refetchInterval: 5000,
    // The callers wait for a fetch after mount: a restored cache entry can
    // come from an API that sent no areas, sections or holders.
    refetchOnMount: "always",
  });
}

export function useUserRoles(userId: string) {
  return useQuery({
    queryKey: ["user-roles", userId],
    queryFn: () => api.fetchUserRoles(userId),
    refetchInterval: 5000,
    refetchOnMount: "always",
  });
}

/** Role writes change the catalog, each person's role names, and the caller's own grants. */
function useRoleInvalidator() {
  const queryClient = useQueryClient();
  return () => {
    for (const key of ["rbac-roles", "users", "user-roles", "whoami"]) {
      void queryClient.invalidateQueries({ queryKey: [key] });
    }
  };
}

/** Puts the written role in the cached list, so the editor shows it before the refetch. */
function useStoreRole() {
  const queryClient = useQueryClient();
  const invalidate = useRoleInvalidator();
  return (saved: RbacRole) => {
    queryClient.setQueryData<RbacRolesResponse>(
      ROLES_KEY,
      (data) =>
        data && { ...data, roles: [...data.roles.filter((role) => role.id !== saved.id), saved] },
    );
    invalidate();
  };
}

export function useCreateRbacRole() {
  const store = useStoreRole();
  return useMutation({
    mutationFn: (input: RbacRoleCreateInput) => api.createRbacRole(input),
    onSuccess: store,
  });
}

export function useUpdateRbacRole(id: string) {
  const store = useStoreRole();
  const invalidate = useRoleInvalidator();
  return useMutation({
    mutationFn: (input: RbacRoleInput) => api.updateRbacRole(id, input),
    onSuccess: store,
    // The refusal can mean that another admin changed the role: show it.
    onError: () => invalidate(),
  });
}

export function useDeleteRbacRole(id: string) {
  const invalidate = useRoleInvalidator();
  return useMutation({
    mutationFn: () => api.deleteRbacRole(id),
    onSuccess: () => invalidate(),
  });
}

export function useSetUserRoles(userId: string) {
  const queryClient = useQueryClient();
  const invalidate = useRoleInvalidator();
  return useMutation({
    // The server refuses the write when the person no longer holds `held`.
    mutationFn: ({ held, change }: { held: RbacRole[]; change: RoleChange }) =>
      api.setUserRoles(
        userId,
        applyRoleChange(held, change),
        held.map((role) => role.name),
      ),
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: ["user-roles", userId] });
    },
    onSuccess: (saved) => {
      queryClient.setQueryData(["user-roles", userId], saved);
      invalidate();
      // The write records an event and can revoke the person's tokens.
      for (const key of ["user", "user-events"]) {
        void queryClient.invalidateQueries({ queryKey: [key, userId] });
      }
    },
  });
}
