import type { Item } from "@sample/bare/internal";
export class BareHost {
  constructor(private item: Item) {}
  find(): Item { return this.item; }
}
