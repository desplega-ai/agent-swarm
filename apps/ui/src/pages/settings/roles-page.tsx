import type { ColDef, ICellRendererParams } from "ag-grid-community";
import { Plus } from "lucide-react";
import { useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useRbacRoles } from "@/api/hooks/use-rbac-roles";
import type { RbacRole } from "@/api/types";
import { DataGrid } from "@/components/shared/data-grid";
import { MobileList, MobileListRow } from "@/components/shared/mobile-list";
import { PageSkeleton } from "@/components/shared/page-skeleton";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/ui/page-header";
import { useIsMobile } from "@/hooks/use-mobile";
import { MISSING_CATALOG, pagesText, peopleText, ROLES_PATH } from "@/lib/rbac-roles";
import { DefaultRole } from "./default-role";
import { RolesGuard } from "./roles-guard";

function BuiltinTag() {
  return (
    <Badge variant="outline" size="tag">
      Built-in
    </Badge>
  );
}

const COLUMNS: ColDef<RbacRole>[] = [
  {
    field: "name",
    headerName: "Name",
    flex: 1,
    minWidth: 180,
    // The cell also shows the description: put it in the value so the grid
    // repaints the cell when a poll changes it.
    valueGetter: (p) => (p.data ? `${p.data.name} ${p.data.description ?? ""}` : ""),
    cellRenderer: (p: ICellRendererParams<RbacRole>) =>
      p.data ? (
        <div className="w-full min-w-0 leading-tight py-1">
          <div className="flex items-center gap-2">
            <Link
              to={`${ROLES_PATH}/${p.data.id}`}
              className="truncate font-medium"
              onClick={(event) => event.stopPropagation()}
            >
              {p.data.name}
            </Link>
            {p.data.isBuiltin ? <BuiltinTag /> : null}
          </div>
          <div className="text-xs text-muted-foreground truncate">{p.data.description}</div>
        </div>
      ) : null,
  },
  {
    headerName: "Pages",
    colId: "pages",
    width: 100,
    suppressSizeToFit: true,
    cellClass: "font-mono tabular-nums",
    valueGetter: (p) => (p.data?.grantsAll ? "All" : p.data?.sections.length),
  },
  {
    headerName: "People",
    field: "holders",
    width: 100,
    suppressSizeToFit: true,
    cellClass: "font-mono tabular-nums",
  },
];

function RolesList() {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const roles = useRbacRoles();
  const rows = useMemo(
    () => [...(roles.data?.roles ?? [])].sort((a, b) => Number(a.isBuiltin) - Number(b.isBuiltin)),
    [roles.data],
  );

  if (!roles.isFetchedAfterMount) return <PageSkeleton />;

  const problem = roles.error?.message ?? (roles.data?.areas ? null : MISSING_CATALOG);

  return (
    <div className="flex flex-col flex-1 min-h-0 gap-6">
      <PageHeader
        title="Roles"
        description="What people can change, and which pages they see."
        action={
          <Button type="button" size="sm" onClick={() => navigate(`${ROLES_PATH}/new`)}>
            <Plus className="h-4 w-4" />
            New role
          </Button>
        }
      />

      {problem ? (
        <Alert variant="destructive">
          <AlertDescription>Failed to load roles: {problem}</AlertDescription>
        </Alert>
      ) : (
        <>
          {roles.data?.defaultRole ? (
            <DefaultRole roles={rows} defaultRole={roles.data.defaultRole} />
          ) : null}
          {isMobile ? (
            <MobileList label="Roles" emptyMessage="No roles" className="flex-none">
              {rows.map((role) => (
                <MobileListRow
                  key={role.id}
                  to={`${ROLES_PATH}/${role.id}`}
                  title={role.name}
                  status={role.isBuiltin ? <BuiltinTag /> : null}
                  meta={[pagesText(role), peopleText(role.holders)]}
                />
              ))}
            </MobileList>
          ) : (
            <DataGrid
              rowData={rows}
              columnDefs={COLUMNS}
              domLayout="autoHeight"
              pagination={false}
              rowHeight={56}
              emptyMessage="No roles."
              getRowId={(p) => p.data.id}
              onRowClicked={(event) => {
                if (event.data) void navigate(`${ROLES_PATH}/${event.data.id}`);
              }}
            />
          )}
        </>
      )}
    </div>
  );
}

/** Roles list: `GET /api/rbac/roles`. */
export default function RolesPage() {
  return (
    <RolesGuard>
      <RolesList />
    </RolesGuard>
  );
}
