import type { Fact, Source, Sourced } from "./types.js";

/**
 * Evidence ledger: the single place facts are recorded. The memo may only state
 * figures that exist here, and every fact points at the source it was read from.
 */
export class Ledger {
  readonly sources: Source[] = [];
  readonly facts: Fact[] = [];

  addSource(s: Sourced<unknown>["source"]): Source {
    const existing = this.sources.find((x) => x.url === s.url);
    if (existing) return existing;
    const src: Source = { ...s, id: `S${this.sources.length + 1}` };
    this.sources.push(src);
    return src;
  }

  addFact(
    sourceId: string,
    label: string,
    value: Fact["value"],
    display: string,
    path?: string,
    opts?: { partial?: boolean },
  ): Fact {
    const dup = this.facts.find((f) => f.sourceId === sourceId && f.label === label && f.path === path);
    if (dup) return dup;
    const fact: Fact = { id: `F${this.facts.length + 1}`, label, value, display, sourceId, path, ...(opts?.partial ? { partial: true } : {}) };
    this.facts.push(fact);
    return fact;
  }

  fact(id: string): Fact | undefined {
    return this.facts.find((f) => f.id === id);
  }

  source(id: string): Source | undefined {
    return this.sources.find((s) => s.id === id);
  }

  byLabel(label: string): Fact | undefined {
    return this.facts.find((f) => f.label === label);
  }
}
