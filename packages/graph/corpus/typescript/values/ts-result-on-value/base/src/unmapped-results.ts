import { BareHost } from "../packages/host/bare-host";
import { Item } from "./item";
describe("declared results", () => {
  let host: BareHost;
  beforeEach(() => { host = new BareHost(new Item()); });
  it("follows a captured typed receiver", () => {
    const item = host.find();
    item.normalize();
  });
  it("follows a constructed receiver", () => {
    const host = new BareHost(new Item());
    host.find().normalize();
  });
});
