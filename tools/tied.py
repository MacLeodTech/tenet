#!/usr/bin/env python3
"""Which resources of a plan another resource's argument names, from the references its configuration writes."""
from access import BY_INSTANCE, agrees, block_named, fits, key_of, picked, unindexed


def referred(configuration, instances, address, argument, kinds):
    """The instances of these kinds that the argument of the resource at `address` refers to: empty when it refers to
    none, None when it names a block of several and which instance cannot be told."""
    prefix, _, named = configuration.get(unindexed(address), ("", "", {}))
    written = named.get(argument, [])
    if any(r.startswith("each.value") for r in written): written = written + named.get("(for_each_expression)", [])
    blocks = [b for b in dict.fromkeys(block_named(prefix, r) for r in written)
              if configuration.get(b, ("", ""))[1] in kinds]
    found = []
    for block in blocks:
        some = [a for a in instances if unindexed(a) == block and agrees(address, a)]
        followed = [r for r in written if r.startswith("@") and block_named(prefix, r) == block]
        if followed: some = [a for a in some if any(fits(address, a, r) for r in followed)]
        keys = picked(written, block)
        if keys: some = [a for a in some if key_of(a) in keys]
        elif len(some) > 1:
            # A key the module call passes in is not this resource's own, so it does not say which instance.
            passed = any(r.startswith(("@each.", "@count.")) for r in written)
            # Nor is `b[each.value.x]`, which picks by something the loop holds.
            own = named.get(argument, [])
            passed = passed or any(r.startswith("each.value.") for r in own) and any(
                block_named(prefix, r) == block for r in own)
            if passed or not any(r.startswith(BY_INSTANCE) for r in written): return None
            some = [a for a in some if key_of(a) == key_of(address)]
            if not some: return None
        found += some
    return list(dict.fromkeys(found))
