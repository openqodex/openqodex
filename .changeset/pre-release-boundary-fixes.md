---
"openqodex": patch
---

A blank `repos:` or `models:` list under a keyed provider in `~/.openqodex/config.yaml`, also one whose only entry is commented out, is now refused with its line. Before, it read as no limit and opened the provider to every repository or every model. Leave the key out to mean no limit. A provider refused for anything but its address or key variable, such as this or an unknown key, still holds that variable, so no provider below it can send the key to another address.

A staged review whose verifier left its boundary after its last answer now ends incomplete with the breach as its cause. Before, a verifier that held a scanner candidate made the review stop with "staged assembly could not be checked", and side by side the other reviewer's answer counted as a complete review.

When Antigravity sends something the review cannot read after its last answer, a line that is not a protocol message or output that ends inside a line included, the review now ends incomplete, as when its output is not read to its end. Before, that answer still counted.
