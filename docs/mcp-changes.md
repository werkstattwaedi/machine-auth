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

## inventory

Articles people can buy, and the printed price lists. Read them with search_catalog, or with query_data from catalog and price_lists. The prices are worked out in a spreadsheet outside; take finished ones from there and never calculate any yourself. A price counts for what is recorded from then on; what is on an open visit keeps its price.

### replace_catalog

Makes the articles of a workshop, or of one category in it, exactly the given list. Known codes are updated, new ones added, and an article that isn't in the list is switched off. So give all of them, never only the changed ones; for a few use set_catalog_item. Machine time, services, membership and badge are no part of it.

Needs `catalog.write`.

```ts
{
  where: {
    workshop: "holz" | "metall" | "textil" | "keramik" | "schmuck" | "glas" | "stein" | "malen" | "makerspace" | "diverses"
    // The path from the top, e.g. [Platten]. — 1 to 3 entries
    category?: string[]
  }
  // Workshops whose whole list is in this change, too: their articles may move to this one. — up to 10 entries
  movedFrom?: ("holz" | "metall" | "textil" | "keramik" | "schmuck" | "glas" | "stein" | "malen" | "makerspace" | "diverses")[]
  // 1 to 1000 entries
  items: ({
    // 4 digits, as on the label
    code: string
    // As on the label, e.g. Sperrholz Birke — 1 to 80 characters
    labelName: string
    // As on the label, e.g. 4 mm — up to 40 characters
    labelMass?: string
    // Path from the top, e.g. [Platten, Sperrholz]. — 1 to 3 entries
    category: string[]
    // All ways to buy it; replaces the old ones. The first is the article itself. — 1 to 20 entries
    variants: ({
      // Never changes, e.g. default, a3.
      id: string
      // Needed for a new variant but the first. Left out, it stays. — up to 60 characters
      label?: string
      // What the price is for: m², m, kg, piece, hour, litre of resin, any amount.
      pricingModel: "area" | "length" | "weight" | "count" | "time" | "sla" | "direct"
      unitPrice: {
        // CHF, at most 2 decimals — 0 to 100000
        default: number
        // null: members pay the same. Left out: their price stays as it is. — 0 to 100000
        member?: number | null
      }
    })[]
  })[]
}
```

### set_catalog_item

Creates an article (without `item`; needs code, labelName, workshops and variants) or changes one. Leave out what should stay. Of machine time, services, membership and badge only the description and the prices can change.

Needs `catalog.write`.

```ts
{
  // Handle or code of the article, or {"new": label} for one that this change creates.
  item?: Handle
  // 4 digits; only for a new one. Without it you learn a free one.
  code?: string
  // 1 to 80 characters
  labelName?: string
  // up to 40 characters
  labelMass?: string | null
  // 1 to 10 entries
  workshops?: ("holz" | "metall" | "textil" | "keramik" | "schmuck" | "glas" | "stein" | "malen" | "makerspace" | "diverses")[]
  // Path from the top. [Sonstiges] for a new one if left out. — 1 to 3 entries
  category?: string[]
  // All ways to buy it; replaces the old ones. The first is the article itself. — 1 to 20 entries
  variants?: ({
    // Never changes, e.g. default, a3.
    id: string
    // Needed for a new variant but the first. Left out, it stays. — up to 60 characters
    label?: string
    // What the price is for: m², m, kg, piece, hour, litre of resin, any amount.
    pricingModel: "area" | "length" | "weight" | "count" | "time" | "sla" | "direct"
    unitPrice: {
      // CHF, at most 2 decimals — 0 to 100000
      default: number
      // null: members pay the same. Left out: their price stays as it is. — 0 to 100000
      member?: number | null
    }
  })[]
  active?: boolean
  // Whether visitors can pick it themselves.
  userCanAdd?: boolean
  // up to 500 characters
  description?: string | null
}
```

### remove_catalog_item

Deletes an article that no visit refers to, such as one made by mistake; any other is switched off. Takes it off the price lists, too.

Needs `catalog.write`.

```ts
{
  // Handle or code of the article, or {"new": label} for one that this change creates.
  item: Handle
}
```

### set_price_list

Creates a price list to print (without `priceList`; needs name and addItems) or changes one. All articles have to be of the same workshop. The sheet itself is printed in the admin app.

Needs `catalog.write`.

```ts
{
  // the price list to change
  priceList?: Handle
  // 1 to 80 characters
  name?: string
  // up to 200 characters
  footer?: string | null
  active?: boolean
  // 1 to 300 entries
  addItems?: Handle[]
  // 1 to 300 entries
  removeItems?: Handle[]
}
```

### remove_price_list

Deletes a price list. The articles stay.

Needs `catalog.write`.

```ts
{
  // the price list
  priceList: Handle
}
```

## visits

What is on a visit: an open one is changed directly, one with a bill gets a corrected bill. Read checkouts, checkouts/items and bills with query_data first; usage_machine has the machine time. Visits with a membership or a badge on the bill, and paid ones, can't be corrected.

### set_visit

Changes the lines of an open visit, or cancels it. For one that has a bill use correct_visit.

Needs `visits.write`.

```ts
{
  // the visit (checkouts)
  visit: Handle
  // 1 to 100 entries
  lines?: {
    // the line (checkouts/items)
    line: Handle
    // In the unit of the price: pieces, m, m², kg or hours. — up to 100000
    quantity?: number
    // Instead of quantity where the price is per m².
    sizeCm?: {
      // up to 10000
      length: number
      // up to 10000
      width: number
    }
    // CHF for the whole line; only where the amount was typed (pricingModel direct) or for resin (sla). — 0 to 100000
    totalPrice?: number
    // Nothing else with it.
    remove?: true
  }[]
  // 1 to 30 entries
  addLines?: {
    // Handle or code of the article, or {"new": label} for one that this change creates.
    item: Handle
    // Id of one of its variants; the first if left out. — up to 40 characters
    variantId?: string
    // In the unit of the price: pieces, m, m², kg or hours. — up to 100000
    quantity?: number
    // Instead of quantity where the price is per m².
    sizeCm?: {
      // up to 10000
      length: number
      // up to 10000
      width: number
    }
    // CHF for the whole line; only where the amount was typed (pricingModel direct) or for resin (sla). — 0 to 100000
    totalPrice?: number
  }[]
  // Cancels all of it. Nothing else with it.
  cancel?: true
}
```

### correct_visit

Corrects or cancels visits that have an unpaid bill (or one of CHF 0): the bill is cancelled and, unless `cancel`, replaced by a corrected one, which goes out by mail. Leave out what should stay. Put visits on the same Sammelrechnung into one operation, or it is replaced several times. A line with another price than in the catalog, and a new person, are only possible in the admin app.

Needs `visits.write`.

```ts
{
  // The person reads it in the mail.
  reason: "wrong_quantity" | "wrong_item" | "not_taken" | "recorded_twice" | "wrong_usage_type" | "wrong_persons" | "on_request"
  // 1 to 10 entries
  visits: ({
    // the visit (checkouts)
    visit: Handle
    // 1 to 100 entries
    lines?: {
      // the line (checkouts/items)
      line: Handle
      // In the unit of the price: pieces, m, m², kg or hours. — up to 100000
      quantity?: number
      // Instead of quantity where the price is per m².
      sizeCm?: {
        // up to 10000
        length: number
        // up to 10000
        width: number
      }
      // CHF for the whole line; only where the amount was typed (pricingModel direct) or for resin (sla). — 0 to 100000
      totalPrice?: number
      // Nothing else with it.
      remove?: true
    }[]
    // 1 to 30 entries
    addLines?: {
      // Handle or code of the article, or {"new": label} for one that this change creates.
      item: Handle
      // Id of one of its variants; the first if left out. — up to 40 characters
      variantId?: string
      // In the unit of the price: pieces, m, m², kg or hours. — up to 100000
      quantity?: number
      // Instead of quantity where the price is per m².
      sizeCm?: {
        // up to 10000
        length: number
        // up to 10000
        width: number
      }
      // CHF for the whole line; only where the amount was typed (pricingModel direct) or for resin (sla). — 0 to 100000
      totalPrice?: number
    }[]
    // 1 to 30 entries
    persons?: ({
      // Place in `persons` of the visit, from 0. — whole number, 0 to 99
      person: number
      usageType?: "regular" | "materialbezug" | "ermaessigt" | "hangenmoos" | "volunteering" | "intern"
      userType?: "erwachsen" | "kind" | "firma"
      // true: pays no entry fee, as if already paid that day.
      feeWaived?: boolean
      // Nothing else with it.
      remove?: true
    })[]
    // CHF — 0 to 100000
    tip?: number
    // Cancels all of it. Nothing else with it.
    cancel?: true
  })[]
}
```

## bills

Bills that are out: whether they are paid, their mail, and the bill for the next year of a membership. Read them with query_data from bills. If something on a bill is wrong, correct the visit it is for (area visits).

### set_bill_payment

Marks a bill as paid, or as not paid after all. Only for money somebody has seen arrive on the account. A payment that Wallee confirmed can't be taken back.

Needs `bills.write`.

```ts
{
  // the bill
  bill: Handle
  paid: boolean
  // Needed with paid: true.
  paidVia?: "raisenow" | "ebanking"
  // Booking date, YYYY-MM-DD. Today if left out. — date
  paidAt?: string
}
```

### send_bill

Sends the mail with the bill or receipt (again), only to the address stored for the person. If that is wrong, somebody has to change it in the admin app first.

Needs `bills.write`.

```ts
{
  // the bill
  bill: Handle
}
```

### cancel_renewal

Cancels the unpaid bill for the next year of a membership, takes back the year it added, and ends the renewal, so that no other bill follows.

Needs `bills.write`.

```ts
{
  // the bill; its source is membership-renewal
  bill: Handle
  // The person reads it in the mail.
  reason: "left" | "on_request"
}
```
