# Changes Claude can propose

<!-- Generated from functions/src/mcp/change/. Don't edit: `npm run mcp:schema` in functions/. -->

The operations of the MCP server ([ADR-0057](adr/0057-changes-through-the-mcp-server.md)), as Claude gets them from `describe_changes`. The descriptions are written for Claude.

`Handle` is the encrypted id of a record from a query, or `{"new": label}` for one that the same change creates. `?` marks what may be left out.

One change is one call of `propose_changes`. Its operations run in order; `as` gives a record that one of them creates a label for the later ones:

```json
{
  "session": "from describe_data",
  "title": "Kreissäge nur noch mit Einführung",
  "operations": [
    {
      "op": "set_permission",
      "as": "saw",
      "name": "Kreissäge"
    },
    {
      "op": "set_machine",
      "machine": "machine/7k2f…",
      "requiredPermission": [
        {
          "new": "saw"
        }
      ]
    }
  ]
}
```

## greetings

What a person sees on the kiosk after holding their badge to it. Read the greetings with query_data from greeting_rules and the pictures from greeting_illustrations. Titles are in Swiss German, the rest in German without ß. A change shows from the next badge on. Conditions: situation, dayNumber, date, weekday, hour, weather, topWorkshop; there is no year, so a greeting for one occasion has to be switched off again.

### set_greeting

Creates a greeting (without `greeting`; needs name and texts) or changes one. Leave out what should stay. Titles: without {name} and {n} at most 22 characters, 28 with layout steps. line: 120. Tiles: heading 16, text 82. {name} is the first name, {n} the day number; each at most once per text.

Needs `greetings.write`.

```ts
{
  // the greeting to change
  greeting?: Handle
  // For the list in the admin app; not shown at the kiosk.
  name?: string
  // true for a new one if left out.
  active?: boolean
  // 1–7; the lowest matching one wins. 1 Erster Badge, 2 Mitgliedschaft, 3 Neuer Badge, 4 Meilensteine, 5 Welttage, 6 Wetter, 7 Alltag. 7 for a new one if left out. — whole number
  rank?: number
  // 1–10: how often, compared with others of the same rank. — whole number
  weight?: number
  // wimpel: with a string of pennants, to celebrate. steps: explains with 3 tiles.
  layout?: "standard" | "wimpel" | "steps"
  // Conditions; all given must hold, {} = always. Give them all: it replaces the old ones.
  when?: {
    // firstBadge: never been here; only greetings with this condition show then. membership: just became active.
    situation?: "firstBadge" | "newBadge" | "membership"
    // Which day in the workshop it is, e.g. [10].
    dayNumber?: number[]
    // Every year again. A range includes both days and may go over the end of the year.
    date?: {
      kind: "day"
      // MM-DD
      day: string
    } | {
      kind: "range"
      // MM-DD
      from: string
      // MM-DD
      to: string
    } | {
      kind: "nthWeekday"
      // 2 = the second one in the month — whole number, 1 to 5
      nth: number
      // 1 = Monday — whole number, 1 to 7
      weekday: number
      // whole number, 1 to 12
      month: number
    }
    // 1 = Monday … 7 = Sunday
    weekday?: number[]
    // Full hours, `to` not included: 9 to 12 ends at 11:59.
    hour?: {
      // whole number
      from: number
      // whole number
      to: number
    }
    weather?: "rain" | "heat" | "snow" | "frost"
    // Where the person mostly works.
    topWorkshop?: "holz" | "metall" | "textil" | "keramik" | "schmuck" | "glas" | "stein" | "malen" | "makerspace" | "diverses"
  }
  // a greeting_illustrations record
  illustration?: Handle | null
  // All texts of the greeting; the list replaces the old one. A person sees one of them, another one on the next day.
  texts?: {
    title: string
    // May be "".
    line: string
    // Exactly 3, and only with layout steps.
    tiles?: {
      heading: string
      text: string
    }[]
  }[]
}
```

### remove_greeting

Deletes a greeting. To pause one, use set_greeting with active false.

Needs `greetings.write`.

```ts
{
  // the greeting
  greeting: Handle
}
```

### set_greeting_picture

Adds a picture (without `picture`; needs name and svg) or changes one. It stands to the right of the text on a wall in the colour `tint`. The SVG needs xmlns="http://www.w3.org/2000/svg" and viewBox="0 0 320 240", without scripts or anything from outside; text {n} becomes the day number.

Needs `greetings.write`.

```ts
{
  // the picture to change
  picture?: Handle
  name?: string
  // #rrggbb; #f6edd8 if left out.
  tint?: string
  // What is left after cleaning may have 100 KB; editors leave a lot behind. — up to 500000 characters
  svg?: string
}
```

### remove_greeting_picture

Deletes a picture. Refused while a greeting uses it, also a switched-off one; an earlier operation of the same change may give that greeting another picture.

Needs `greetings.write`.

```ts
{
  // the picture
  picture: Handle
}
```

### set_greeting_settings

The line that explains the kiosk to newcomers, and from when weather counts as such. howto has at most 240 characters.

Needs `greetings.write`.

```ts
{
  howto?: string
  weather?: {
    // Rain from this many mm in the last hour.
    rainMm?: number
    // Precipitation up to this °C is snow.
    snowMaxC?: number
    // Heat from this °C.
    heatC?: number
    // Frost up to this °C.
    frostC?: number
  }
}
```

## memberships

Memberships of the association: who is a member, until when, and whether they renew. Read them with query_data from memberships. Members pay lower prices. A person is in at most one active membership; to move somebody, take them out first and add them in a later operation of the same change. A bill for the next year goes out by itself about 30 days before the end and adds the year at once, paid or not.

### set_membership

Creates a membership (without `membership`; needs type and ownerUserId) or changes one. Leave out what should stay. No bill is made for it.

Needs `memberships.write`.

```ts
{
  // the membership to change
  membership?: Handle
  type?: "single" | "family"
  // the person who pays; has to be a member, too
  ownerUserId?: Handle
  // Last day, YYYY-MM-DD. For a new one, in a year if left out. — date
  validUntil?: string
  // Instead of validUntil: from the last day on, or from today if that is over. — whole number, 1 to 730
  extendDays?: number
  // cancelled ends it at once for everyone on it. To let it run out instead, set autoRenew to false.
  status?: "active" | "cancelled"
  // Whether a bill for the next year goes out.
  autoRenew?: boolean
  // Only people with their own login. — up to 20 entries
  addMembers?: Handle[]
  // up to 20 entries
  removeMembers?: Handle[]
}
```

## permissions

What people may do. A machine requires permissions, and a person needs every one of them to use it. Read them with query_data from permission, machine (requiredPermission) and users (permissions). A change counts from the next badge on; a session that runs goes on. A machine can't be taken out of service here.

### set_permission

Creates a permission (without `permission`; needs a name) or renames or describes one. It does nothing until a machine requires it (set_machine).

Needs `machines.write`.

```ts
{
  // the permission to change
  permission?: Handle
  // 1 to 80 characters
  name?: string
  // up to 500 characters
  description?: string | null
}
```

### remove_permission

Deletes a permission. Refused while a person holds it, a machine requires it or a course that isn't closed grants it. Earlier operations of the same change may take it away from people and machines.

Needs `machines.write`.

```ts
{
  // the permission
  permission: Handle
}
```

### set_person_permissions

Grants permissions to people for good, or takes them away. One that a course gave for a while becomes permanent by granting it. People and permissions are the same for all; use several operations where they differ.

Needs `people.write`.

```ts
{
  // 1 to 100 entries
  people: Handle[]
  // At least one of grant and revoke. — 1 to 20 entries
  grant?: Handle[]
  // 1 to 20 entries
  revoke?: Handle[]
}
```

### set_machine

Which permissions a machine requires; a person needs all of them. The list replaces the old one. An empty one lets everybody with a badge use the machine, so it also needs openToAll.

Needs `machines.write`.

```ts
{
  // the machine
  machine: Handle
  // up to 5 entries
  requiredPermission: Handle[]
  // Only with an empty list, and if asked for.
  openToAll?: true
}
```

## badges

The badges people hold to machines and the kiosk. Read them with query_data from tokens, by userId. A blocked one stops working at once; a session that runs goes on. A new badge can't be registered here, that takes the badge itself.

### set_badge

Blocks a badge, such as a lost one, or unblocks it.

Needs `people.write`.

```ts
{
  // the badge (tokens)
  badge: Handle
  blocked: boolean
}
```
