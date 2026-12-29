import { Plus } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useConnections } from "@/hooks/use-connections";
import { ConnectionCard } from "./connection-card";
import { ConnectionFormDialog } from "./connection-form-dialog";

export function ConnectionsSection({ readOnly = false }: { readOnly?: boolean }) {
  const {
    connections,
    activeConnection,
    dialogOpen,
    setDialogOpen,
    editTarget,
    deleteTarget,
    setDeleteTarget,
    handleAdd,
    handleEdit,
    handleSubmit,
    handleDelete,
    handleActivate,
  } = useConnections();

  return (
    <div className="space-y-4">
      {!readOnly ? (
        <div className="flex justify-end">
          <Button onClick={handleAdd} size="sm" className="gap-1">
            <Plus className="h-3.5 w-3.5" /> Add server
          </Button>
        </div>
      ) : null}

      <div className="space-y-3">
        {connections.map((conn) => (
          <ConnectionCard
            key={conn.id}
            connection={conn}
            isActive={activeConnection?.id === conn.id}
            showActive={connections.length > 1}
            readOnly={readOnly}
            onActivate={() => handleActivate(conn.id)}
            onEdit={() => handleEdit(conn)}
            onDelete={() => setDeleteTarget(conn)}
          />
        ))}
      </div>

      {!readOnly ? (
        <ConnectionFormDialog
          key={editTarget?.id ?? "new"}
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          editConnection={editTarget}
          onSubmit={handleSubmit}
        />
      ) : null}

      <AlertDialog
        open={!readOnly && !!deleteTarget}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this server?</AlertDialogTitle>
            <AlertDialogDescription>
              {connections.length === 1 ? (
                <>
                  This is your only server. Deleting it clears all settings and returns you to the
                  setup screen.
                </>
              ) : (
                <>
                  This removes <strong>{deleteTarget?.name}</strong> and its saved key from this
                  dashboard. It cannot be undone.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={handleDelete}>
              Delete server
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
