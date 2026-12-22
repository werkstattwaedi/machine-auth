// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { createFileRoute, Link } from "@tanstack/react-router"
import { useDocument, useCollection } from "@modules/lib/firestore"
import { useFirestoreMutation } from "@modules/hooks/use-firestore-mutation"
import { useAsyncMutation } from "@modules/hooks/use-async-mutation"
import { rpcCallable } from "@modules/lib/rpc"
import { grantedPermissionIds } from "@oww/shared"
import {
  permissionRef,
  machineRef,
  machinesCollection,
  usersCollection,
} from "@modules/lib/firestore-helpers"
import { useDb, useFunctions } from "@modules/lib/firebase-context"
import { formatFullName } from "@modules/lib/username-utils"
import { PageLoading } from "@modules/components/page-loading"
import { PageHeader } from "@modules/components/page-header"
import { Card, CardContent, CardHeader, CardTitle } from "@modules/components/ui/card"
import { Button } from "@modules/components/ui/button"
import { Input } from "@modules/components/ui/input"
import { Label } from "@modules/components/ui/label"
import { Textarea } from "@modules/components/ui/textarea"
import { ConfirmDialog } from "@modules/components/confirm-dialog"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@modules/components/ui/table"
import { useForm } from "react-hook-form"
import { Loader2, Save, X } from "lucide-react"
import { useEffect, useMemo, useState } from "react"

export const Route = createFileRoute(
  "/_authenticated/permissions/$permissionId",
)({
  component: PermissionDetailPage,
})

interface PermissionFormValues {
  name: string
  description: string
}

function PermissionDetailPage() {
  const db = useDb()
  const { permissionId } = Route.useParams()
  const { data: permission, loading } = useDocument(
    permissionRef(db, permissionId),
  )
  const { data: allUsers } = useCollection(usersCollection(db))
  const { data: allMachines } = useCollection(machinesCollection(db))
  const { update, loading: saving } = useFirestoreMutation()
  const functions = useFunctions()
  // Removing it from a person goes through the server (#843): the rules
  // pin `users.permissions` for every client.
  const revokeMutation = useAsyncMutation({
    context: "admin.permission.revoke",
    successMessage: "Berechtigung entfernt",
    errorMessage: "Berechtigung konnte nicht entfernt werden",
  })
  const [revokeTarget, setRevokeTarget] = useState<{
    type: "user" | "machine"
    id: string
    name: string
  } | null>(null)

  const { register, handleSubmit, reset } = useForm<PermissionFormValues>()

  useEffect(() => {
    if (permission) {
      reset({
        name: permission.name,
        description: permission.description ?? "",
      })
    }
  }, [permission, reset])

  const referencingUsers = useMemo(
    () =>
      allUsers.filter((u) =>
        grantedPermissionIds(u.permissions).includes(permissionId),
      ),
    [allUsers, permissionId],
  )

  const referencingMachines = useMemo(
    () =>
      allMachines.filter((m) =>
        (m.requiredPermission ?? []).some((p) => p.id === permissionId),
      ),
    [allMachines, permissionId],
  )

  if (loading) return <PageLoading />
  if (!permission) return <div>Berechtigung nicht gefunden.</div>

  const onSubmit = async (values: PermissionFormValues) => {
    await update(
      permissionRef(db, permissionId),
      {
        name: values.name,
        description: values.description || null,
      },
      { successMessage: "Berechtigung gespeichert" },
    )
  }

  const handleRevoke = async () => {
    if (!revokeTarget) return

    if (revokeTarget.type === "user") {
      try {
        await revokeMutation.mutate(async () => {
          await rpcCallable(functions, "authCall", "revokePermission")({
            userId: revokeTarget.id,
            permissionId,
          })
        })
      } catch {
        return
      }
    } else {
      const machine = allMachines.find((m) => m.id === revokeTarget.id)
      if (!machine) return
      const filtered = (machine.requiredPermission ?? [])
        .filter((p) => p.id !== permissionId)
        .map((p) => permissionRef(db, p.id))
      await update(
        machineRef(db, revokeTarget.id),
        { requiredPermission: filtered },
        { successMessage: "Berechtigung entfernt" },
      )
    }

    setRevokeTarget(null)
  }

  return (
    <div>
      <PageHeader
        title={permission.name || "Berechtigung"}
        backTo="/permissions"
        backLabel="Zurück zu Berechtigungen"
      />

      <Card className="mb-6">
        <CardContent className="pt-6">
          <form
            onSubmit={handleSubmit(onSubmit)}
            className="space-y-4 max-w-lg"
          >
            <div className="space-y-2">
              <Label htmlFor="perm-name">Name</Label>
              <Input id="perm-name" {...register("name")} />
            </div>
            <div className="space-y-2">
              <Label htmlFor="perm-description">Beschreibung</Label>
              <Textarea
                id="perm-description"
                placeholder="Optionale Beschreibung..."
                {...register("description")}
              />
            </div>
            <Button type="submit" disabled={saving}>
              {saving ? (
                <Loader2 className="h-4 w-4 animate-spin mr-2" />
              ) : (
                <Save className="h-4 w-4 mr-2" />
              )}
              Speichern
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Verwendet von</CardTitle>
          <p className="text-sm text-muted-foreground">
            {referencingUsers.length} Benutzer, {referencingMachines.length}{" "}
            Maschinen
          </p>
        </CardHeader>
        <CardContent className="space-y-6">
          {referencingUsers.length > 0 && (
            <div>
              <h4 className="text-sm font-medium mb-2">Benutzer</h4>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead className="w-24">Aktion</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {referencingUsers.map((user) => (
                    <TableRow key={user.id}>
                      <TableCell>
                        <Link
                          to="/users/$userId"
                          params={{ userId: user.id }}
                          className="hover:underline"
                        >
                          {formatFullName(user, user.id)}
                        </Link>
                      </TableCell>
                      <TableCell>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            setRevokeTarget({
                              type: "user",
                              id: user.id,
                              name: formatFullName(user, user.id),
                            })
                          }
                        >
                          <X className="h-3 w-3 mr-1" />
                          Entfernen
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          {referencingMachines.length > 0 && (
            <div>
              <h4 className="text-sm font-medium mb-2">Maschinen</h4>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead className="w-24">Aktion</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {referencingMachines.map((machine) => (
                    <TableRow key={machine.id}>
                      <TableCell>
                        <Link
                          to="/machines/$machineId"
                          params={{ machineId: machine.id }}
                          className="hover:underline"
                        >
                          {machine.name || machine.id}
                        </Link>
                      </TableCell>
                      <TableCell>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() =>
                            setRevokeTarget({
                              type: "machine",
                              id: machine.id,
                              name: machine.name || machine.id,
                            })
                          }
                        >
                          <X className="h-3 w-3 mr-1" />
                          Entfernen
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}

          {referencingUsers.length === 0 &&
            referencingMachines.length === 0 && (
              <p className="text-sm text-muted-foreground">
                Diese Berechtigung wird aktuell nicht verwendet.
              </p>
            )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={!!revokeTarget}
        onOpenChange={(open) => !open && setRevokeTarget(null)}
        title="Berechtigung entfernen"
        description={
          revokeTarget
            ? `Soll die Berechtigung "${permission.name}" von "${revokeTarget.name}" entfernt werden?`
            : ""
        }
        confirmLabel="Entfernen"
        destructive
        onConfirm={handleRevoke}
      />
    </div>
  )
}
