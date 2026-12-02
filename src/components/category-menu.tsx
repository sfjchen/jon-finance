/**
 * Searchable category menu in a popover: spending categories with their detailed children, plus an optional
 * "Not spending" entry. Used by the review workspace for one row ("c") and for a whole group at once.
 */
"use client";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { PRIMARY_CATEGORIES } from "@/lib/categories";

/** Spending primaries only: a payment to a person is filed under one of these or as not spending. */
const SPENDING = PRIMARY_CATEGORIES.filter((p) => p.kind === "expense");

/**
 * Renders the trigger and the menu. `open`/`onOpenChange` let a keyboard shortcut open it; `onPick` receives
 * a category id, or "NOT_SPENDING" for the transfer entry.
 */
export function CategoryMenu({ trigger, open, onOpenChange, onPick, align = "end" }: {
  trigger: React.ReactNode;
  open?: boolean;
  onOpenChange?: (v: boolean) => void;
  onPick: (id: string) => void;
  align?: "start" | "end";
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent className="w-72 p-0" align={align}>
        <Command>
          <CommandInput placeholder="Search categories…" autoFocus />
          <CommandList className="max-h-72">
            <CommandEmpty>No category.</CommandEmpty>
            <CommandGroup heading="Not spending">
              <CommandItem value="not spending transfer family own" onSelect={() => onPick("NOT_SPENDING")}>
                <span className="size-2 rounded-full bg-muted-foreground/50" />
                Not spending (family, own money, passed on)
              </CommandItem>
            </CommandGroup>
            {SPENDING.map((p) => (
              <CommandGroup key={p.id} heading={p.name}>
                <CommandItem value={`${p.name} ${p.id}`} onSelect={() => onPick(p.id)}>
                  <span className="size-2 rounded-full" style={{ backgroundColor: p.color }} />
                  {p.name} <span className="text-muted-foreground text-xs">(general)</span>
                </CommandItem>
                {p.detailed.map((c) => (
                  <CommandItem key={c.id} value={`${p.name} ${c.name} ${c.id}`} onSelect={() => onPick(c.id)}>
                    <span className="size-2 rounded-full" style={{ backgroundColor: p.color }} />
                    {c.name}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
