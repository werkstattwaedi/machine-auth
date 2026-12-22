// Copyright Offene Werkstatt Wädenswil
// SPDX-License-Identifier: MIT

import { useState } from "react"
import { createFileRoute, Link } from "@tanstack/react-router"
import type { GreetingRule } from "@oww/shared"
import { ChevronRight, Plus, TriangleAlert } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@modules/components/ui/button"
import { Card } from "@modules/components/ui/card"
import { Input } from "@modules/components/ui/input"
import { cn } from "@modules/lib/utils"
import { FilterPills } from "@/components/admin/filter-pills"
import { ActionSwitch, HintText } from "@modules/components/hint"
import { useGreetingContent, type StoredRule } from "@/components/greeting/use-greeting-content"
import { GreetingThumb } from "@/components/greeting/greeting-thumb"
import { usePlayOnHover } from "@/components/greeting/use-play-on-hover"
import { GreetingsPage } from "@/components/greeting/greetings-page"
import { useGreetingCall } from "@/components/greeting/use-greeting-call"
import {
  RULE_FILTERS,
  SAMPLE_NAME,
  draftToRule,
  fillShown,
  groupByRank,
  listedCondition,
  matchesSearch,
  printableTexts,
  ruleToDraft,
  sampleNumber,
  unknownRuleReason,
  type RuleFilter,
} from "@/lib/greeting-draft"
import { useRememberedState } from "@/lib/use-remembered-state"

export const Route = createFileRoute("/_authenticated/greetings/")({
  component: GreetingListPage,
})

function GreetingListPage() {
  const { rules } = useGreetingContent()
  const [filter, setFilter] = useRememberedState<RuleFilter>("greetings.filter", () => "all")
  const [search, setSearch] = useRememberedState("greetings.search", () => "")

  const matches = RULE_FILTERS.find((f) => f.value === filter)!.matches
  const groups = groupByRank(rules.filter((r) => matches(r) && matchesSearch(r, search)))

  return (
    <GreetingsPage
      action={
        <Button asChild>
          <Link to="/greetings/new">
            <Plus />
            Gruss erstellen
          </Link>
        </Button>
      }
    >
      <div className="flex flex-wrap justify-between gap-x-4 gap-y-3">
        <FilterPills
          options={RULE_FILTERS.map(({ value, label, matches }) => ({
            value,
            label,
            count: rules.filter(matches).length,
          }))}
          value={filter}
          onChange={setFilter}
        />
        <Input
          className="max-w-[260px]"
          placeholder="Grüsse durchsuchen…"
          aria-label="Grüsse durchsuchen"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {groups.length === 0 && (
        <Card className="p-10 text-center text-sm text-muted-foreground">
          Keine Grüsse gefunden
        </Card>
      )}
      {groups.map(({ rank, label, rules }) => (
        <section key={rank} aria-label={label}>
          <h2 className="mb-2 flex items-center gap-2.5 text-[15px] font-semibold">
            <HintText
              text={`Vorrang ${rank} von 7: Passen mehrere Grüsse, erscheint der mit der kleinsten Zahl.`}
              className="grid size-[22px] place-items-center rounded-full bg-muted font-body text-xs"
            >
              {rank}
            </HintText>
            {label}
          </h2>
          <Card className="gap-0 overflow-hidden py-0">
            {rules.map((rule) => (
              <RuleRow
                key={rule.id}
                rule={rule}
                conditions={rules.some((r) => listedCondition(r) !== null)}
              />
            ))}
          </Card>
        </section>
      ))}
    </GreetingsPage>
  )
}

function RuleRow({
  rule,
  conditions,
}: {
  rule: StoredRule
  /** The group has a column of conditions; else the texts get its room. */
  conditions: boolean
}) {
  const { illustrations } = useGreetingContent()
  const { play, handlers } = usePlayOnHover()
  const save = useGreetingCall<{ id: string; rule: GreetingRule }>("saveGreetingRule", {
    errorMessage: "Gruss konnte nicht umgeschaltet werden",
  })
  // Shown from the click until the write has arrived. The answer to the call
  // and the snapshot come in either order, so neither alone ends it.
  const [target, setTarget] = useState<{ active: boolean; before: string } | null>(null)
  const stamp = JSON.stringify(rule.modifiedAt ?? null)
  if (target && (rule.active === target.active || stamp !== target.before)) setTarget(null)
  const condition = listedCondition(rule)
  const unknown = unknownRuleReason(rule)
  const n = sampleNumber(rule)
  const texts = printableTexts(rule)
  const dim = !rule.active && "opacity-50"

  const toggle = async (active: boolean) => {
    const draft = ruleToDraft(rule)
    if (!draft) return
    setTarget({ active, before: stamp })
    try {
      await save.call({ id: rule.id, rule: draftToRule({ ...draft, active }) })
    } catch {
      setTarget(null)
      return
    }
    toast.success(`«${rule.name}» ${active ? "eingeschaltet" : "ausgeschaltet"}`)
  }

  return (
    <div
      {...handlers}
      data-testid={`greeting-row-${rule.id}`}
      className="relative grid grid-cols-[4rem_minmax(0,1fr)_auto] items-center gap-x-2.5 border-t py-2 pr-3.5 pl-2 text-sm first:border-t-0 hover:bg-muted/40 sm:grid-cols-[4.5rem_minmax(0,1fr)_minmax(0,1.2fr)_auto_1.25rem] sm:gap-x-4 min-[69rem]:grid-cols-[5.25rem_minmax(0,1fr)_minmax(0,1.1fr)_minmax(0,2.4fr)_auto_1.25rem]"
    >
      <GreetingThumb
        illustration={rule.illustration ? illustrations.get(rule.illustration) : undefined}
        n={n}
        play={play}
        className={cn("row-span-2 sm:row-span-1", dim)}
      />
      <span
        className={cn(
          "flex min-w-0 items-center gap-2",
          !condition && "max-sm:row-span-2",
        )}
      >
        <Link
          to="/greetings/$ruleId"
          params={{ ruleId: rule.id }}
          // The whole row opens the rule; only the switch lies above.
          className={cn(
            "min-w-0 font-semibold wrap-anywhere outline-none after:absolute after:inset-0 focus-visible:after:ring-[3px] focus-visible:after:ring-ring/50 focus-visible:after:ring-inset",
            dim,
          )}
        >
          {rule.name || rule.id}
        </Link>
        {unknown && (
          <HintText text={unknown} className="relative z-10 text-destructive" role="img" aria-label="Nicht bekannt">
            <TriangleAlert className="size-4" aria-hidden />
          </HintText>
        )}
      </span>
      <span
        className={cn(
          "min-w-0 text-[13px] text-muted-foreground wrap-anywhere max-sm:col-start-2 max-sm:row-start-2 sm:text-sm sm:text-foreground",
          !condition && "max-sm:hidden",
          !conditions && "min-[69rem]:hidden",
          dim,
        )}
      >
        {condition}
      </span>
      <span
        className={cn(
          "hidden min-w-0 text-muted-foreground min-[69rem]:grid",
          !conditions && "col-span-2",
          dim,
        )}
      >
        {texts.slice(0, 2).map((text, i) => (
          <span key={i} className="truncate">
            {fillShown(`${text.title} ${text.line}`, { name: SAMPLE_NAME, n })}
          </span>
        ))}
        {texts.length > 2 && <span>+ {texts.length - 2} weitere</span>}
      </span>
      <span className="relative z-10 flex max-sm:col-start-3 max-sm:row-span-2 max-sm:row-start-1">
        <ActionSwitch
          aria-label={`${rule.name} eingeschaltet`}
          checked={target?.active ?? rule.active}
          disabled={save.loading}
          unavailable={unknown}
          onCheckedChange={(active) => void toggle(active)}
        />
      </span>
      <ChevronRight className="hidden size-4 text-muted-foreground sm:block" aria-hidden />
    </div>
  )
}
