// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

/** Changes to permissions: which there are, who holds them, which a machine asks for. */

import { FieldPath, getFirestore, type DocumentReference } from "firebase-admin/firestore";
import { z } from "zod";
import { heldPermissionIds, type StoredPermissions } from "@oww/shared";
import { toGrantMap } from "../../auth/permission-grants";
import type { Data, Draft } from "./draft";
import { operation, recordInput, undescribed, type Area } from "./operation";
import { listed, refuse, say, type Phrase } from "./phrase";

const collection = (name: string) => getFirestore().collection(name);
const permissionDoc = (id: string) => collection("permission").doc(id);

/** The firmware's configuration has room for this many. */
const MAX_REQUIRED = 5;

const refsOf = (value: unknown) => (Array.isArray(value) ? value : []) as DocumentReference[];
const requires = (data: Data, id: string) =>
  refsOf(data.requiredPermission).some((r) => r.id === id);

function holders(draft: Draft, permissionId: string) {
  const users = collection("users");
  return draft.find(
    users,
    users.where(
      new FieldPath("permissions", permissionId, "permission"),
      "==",
      permissionDoc(permissionId)
    ),
    (user) => permissionId in toGrantMap(user.permissions as StoredPermissions)
  );
}

const setPermission = operation({
  name: "set_permission",
  area: "permissions",
  capability: "machines.write",
  description:
    "Creates a permission (without `permission`; needs a name) or renames or describes one. It " +
    "does nothing until a machine requires it (set_machine).",
  label: ({ permission }) => (permission ? "Berechtigung ändern" : "Neue Berechtigung"),
  input: z.strictObject({
    permission: recordInput("the permission to change").optional(),
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(500).nullable().optional(),
  }),
  async plan(ctx, { permission, name, description }) {
    const existing = permission === undefined ? null : await ctx.load(permission, "permission");
    const before = existing?.data ?? { description: null };
    const after = {
      ...before,
      ...(name === undefined ? {} : { name }),
      ...(description === undefined ? {} : { description: description || null }),
    } as Data;
    if (!after.name) throw refuse`Eine neue Berechtigung braucht einen Namen.`;
    const same = (other: unknown) =>
      String(other).trim().toLowerCase() === String(after.name).toLowerCase();
    for (const [id, other] of await ctx.draft.all(collection("permission"))) {
      if (id !== existing?.ref.id && same(other.name)) {
        throw refuse`Es gibt schon eine Berechtigung mit diesem Namen: ${permissionDoc(id)}.`;
      }
    }
    ctx.draft.put(existing?.ref ?? (await ctx.create(collection("permission"))), after);
    return undescribed;
  },
});

const removePermission = operation({
  name: "remove_permission",
  area: "permissions",
  capability: "machines.write",
  description:
    "Deletes a permission. Refused while a person holds it or a machine or course uses it; " +
    "earlier operations of the same change may take it away there.",
  label: () => "Berechtigung löschen",
  input: z.strictObject({ permission: recordInput("the permission") }),
  async plan({ draft, load }, { permission }) {
    const { ref } = await load(permission, "permission");
    const people = await holders(draft, ref.id);
    const machines = [...(await draft.all(collection("machine")))].filter(([, m]) =>
      requires(m, ref.id)
    );
    const courses = await draft.find(
      collection("courses"),
      collection("courses").where("permissions", "array-contains", ref),
      (course) => refsOf(course.permissions).some((r) => r.id === ref.id)
    );
    const uses = [
      ...(people.length > 0 ? [say`${people.length} Personen haben sie`] : []),
      ...(machines.length > 0
        ? [say`nötig für ${listed(machines.map(([id]) => collection("machine").doc(id)))}`]
        : []),
      ...(courses.length > 0 ? [say`${courses.length} Kurse vergeben sie`] : []),
    ];
    if (uses.length > 0) {
      throw refuse`Die Berechtigung wird noch gebraucht: ${uses.reduce((a, b) => say`${a}, ${b}`)}.`;
    }
    draft.put(ref, null);
    return undescribed;
  },
});

/** Machines a person can use only because of a permission they hold. */
function machinesFor(user: Data, machines: ReadonlyMap<string, Data>, nowMs: number): string[] {
  const held = new Set(heldPermissionIds(user.permissions as StoredPermissions, nowMs));
  return [...machines]
    .filter(([, { requiredPermission }]) => {
      const required = refsOf(requiredPermission);
      return required.length > 0 && required.every((r) => held.has(r.id));
    })
    .map(([id]) => id);
}

const people = z.array(recordInput("a person (users)")).min(1).max(100);
const permissions = z.array(recordInput("a permission")).min(1).max(20);

const setPersonPermissions = operation({
  name: "set_person_permissions",
  area: "permissions",
  capability: "people.write",
  description:
    "Grants permissions to people for good, or takes them away. One that a course gave for a " +
    "while becomes permanent by granting it. People and permissions are the same for all; use " +
    "several operations where they differ.",
  label: ({ grant, revoke }) =>
    grant && revoke
      ? "Berechtigungen ändern"
      : grant
        ? "Berechtigung erteilen"
        : "Berechtigung entziehen",
  input: z.strictObject({
    people,
    grant: permissions.optional(),
    revoke: permissions.optional(),
  }),
  async plan(ctx, { people: who, grant = [], revoke = [] }) {
    const load = async (values: readonly unknown[]) => {
      const refs = [];
      for (const value of values) refs.push((await ctx.load(value, "permission")).ref);
      return refs;
    };
    const [granted, revoked] = [await load(grant), await load(revoke)];
    if (granted.length + revoked.length === 0) {
      throw refuse`Es fehlt, welche Berechtigung erteilt oder entzogen wird.`;
    }
    const both = granted.find((ref) => revoked.some((r) => r.id === ref.id));
    if (both) throw refuse`${both} kann nicht zugleich erteilt und entzogen werden.`;

    const changed: { ref: DocumentReference; before: Data; after: Data }[] = [];
    const notes: Phrase[] = [];
    for (const value of who) {
      const { ref, data } = await ctx.load(value, "users");
      const map = toGrantMap(data.permissions as StoredPermissions);
      let differs = false;
      for (const permission of granted) {
        const existing = map[permission.id];
        if (existing && !existing.windows) continue;
        if (existing) notes.push(say`${ref}: ${permission} gilt neu dauernd, nicht nur im Kurs.`);
        map[permission.id] = {
          permission,
          grantedAt: ctx.now,
          grantedBy: collection("users").doc(ctx.uid),
          source: "admin",
        };
        differs = true;
      }
      for (const permission of revoked) {
        const existing = map[permission.id];
        if (!existing) continue;
        if (existing.windows) {
          notes.push(say`${ref} hat ${permission} aus einem Kurs und verliert sie auch dort.`);
        }
        delete map[permission.id];
        differs = true;
      }
      if (!differs) continue;
      const after = { ...data, permissions: map };
      ctx.draft.put(ref, after);
      changed.push({ ref, before: data, after });
    }

    return async () => {
      const machines = await ctx.draft.all(collection("machine"));
      const nowMs = ctx.now.toMillis();
      // People for whom the same machines change share a sentence.
      const groups = new Map<
        string,
        { can: boolean; machines: string[]; who: DocumentReference[] }
      >();
      for (const { ref, before, after } of changed) {
        const [had, has] = [before, after].map((user) => machinesFor(user, machines, nowMs));
        for (const can of [true, false]) {
          const ids = can
            ? has.filter((id) => !had.includes(id))
            : had.filter((id) => !has.includes(id));
          if (ids.length === 0) continue;
          const key = `${can}:${ids.join()}`;
          const group = groups.get(key) ?? { can, machines: ids, who: [] };
          group.who.push(ref);
          groups.set(key, group);
        }
      }
      return {
        effects: [
          ...[...groups.values()].map((group) => {
            const which = listed(
              group.machines.map((id) => collection("machine").doc(id)),
              5
            );
            const verb = group.who.length === 1 ? "kann" : "können";
            return group.can
              ? say`${listed(group.who)} ${verb} neu benutzen: ${which}.`
              : say`${listed(group.who)} ${verb} nicht mehr benutzen: ${which}.`;
          }),
          ...notes,
          ...(changed.length > 0 && changed.length < who.length
            ? [say`Bei ${who.length - changed.length} Personen ist es schon so.`]
            : []),
        ],
      };
    };
  },
});

const setMachine = operation({
  name: "set_machine",
  area: "permissions",
  capability: "machines.write",
  description:
    "Which permissions a machine requires; a person needs all of them. The list replaces the old " +
    "one. An empty one lets everybody with a badge use the machine, so it also needs openToAll.",
  label: () => "Maschine ändern",
  input: z.strictObject({
    machine: recordInput("the machine"),
    requiredPermission: z.array(recordInput("a permission")).max(MAX_REQUIRED),
    openToAll: z.literal(true).optional().describe("Only with an empty list, and if asked for."),
  }),
  async plan({ draft, load, now }, { machine, requiredPermission, openToAll }) {
    const { ref, data } = await load(machine, "machine");
    const after = new Map<string, DocumentReference>();
    for (const value of requiredPermission) {
      const permission = (await load(value, "permission")).ref;
      after.set(permission.id, permission);
    }
    if (after.size === 0 && !openToAll) {
      throw refuse`Ohne nötige Berechtigung kann jede Person mit Badge ${ref} benutzen. Das braucht openToAll.`;
    }
    const before = refsOf(data.requiredPermission).map((r) => r.id);
    const unchanged = before.length === after.size && before.every((id) => after.has(id));
    // Only the order would change, and that means nothing.
    if (!unchanged) draft.put(ref, { ...data, requiredPermission: [...after.values()] });

    return async () => {
      if (after.size === 0) return { effects: [say`Alle mit einem Badge können ${ref} benutzen.`] };
      const affected = new Map<string, Data>();
      for (const id of new Set([...before, ...after.keys()])) {
        for (const user of await holders(draft, id)) affected.set(user.ref.id, user.data);
      }
      const may = (required: readonly string[]) =>
        [...affected]
          .filter(([, user]) => {
            const held = heldPermissionIds(user.permissions as StoredPermissions, now.toMillis());
            return required.every((id) => held.includes(id));
          })
          .map(([id]) => id);
      const can = may([...after.keys()]);
      const refs = (ids: string[]) => ids.map((id) => collection("users").doc(id));
      if (before.length === 0) {
        return {
          effects: [
            say`Bisher konnten alle mit einem Badge ${ref} benutzen, neu noch ${can.length} Personen.`,
          ],
        };
      }
      const could = may(before);
      const lose = could.filter((id) => !can.includes(id));
      const gain = can.filter((id) => !could.includes(id));
      return {
        effects: [
          ...(lose.length > 0
            ? [say`Nicht mehr benutzen können sie: ${listed(refs(lose), 5)}.`]
            : []),
          ...(gain.length > 0 ? [say`Neu benutzen können sie: ${listed(refs(gain), 5)}.`] : []),
          ...(can.length === 0 ? [say`Danach kann niemand ${ref} benutzen.`] : []),
        ],
      };
    };
  },
});

export const PERMISSION_OPERATIONS = [
  setPermission,
  removePermission,
  setPersonPermissions,
  setMachine,
];

export const PERMISSIONS_AREA: Area = {
  description:
    "What people may do. A machine requires permissions, and a person needs every one of them to " +
    "use it. Read them with query_data from permission, machine (requiredPermission) and users " +
    "(permissions). A change counts from the next badge on; a session that runs goes on. A " +
    "machine can't be taken out of service here.",
};
